// room.* — the rooms (shared/room.ts ROOM_RPC), registered with
// registerFactoryRpcModule (main/factory/factoryHost.ts).
//
// Who may call what (the handler is the gate; design §13 rules 1–2):
//   room.post     a bot: a card of a BOT_POSTABLE_CARD_KINDS kind into its own
//                 workspace's room, actor = its binding, in the thread of the
//                 wake it is running unless it names one; each bot it
//                 `mentions` (existing, enabled, not itself) is stored in
//                 refs.botIds and woken once through the handoff router (a
//                 `message` in the poster's chain). The operator: a `human`
//                 card into the named workspace's room, which is also a
//                 `human.message` fact and a priority-0 wake for each bot it is
//                 for (humanMessage.ts: the `mentions`, else the `to` role,
//                 else every bot of the room; in a group chat's thread, its
//                 members or those it names). Addressing is a field, never
//                 text: an `@name` in a card wakes nobody. Posts are
//                 idempotent by clientPostId. A bot whose conversation holds
//                 data from a signed-in task (conversationMarks.ts) posts
//                 only in its own 1:1, and mentions no bot.
//   room.read     a bot: its own room (a Coordinator-template bot, by its live
//                 profile: any room), never another bot's 1:1, a group chat
//                 it is not in (a Coordinator reads every one) or work those
//                 started without it (RoomWriter.threadHidden); the operator:
//                 any room, and may record its read position (markThroughSeq).
//   room.search   a bot: its own room only (no Coordinator extension), never
//                 a guest's cards or what room.read leaves out, and its own
//                 work items (savedFor); the operator: any room.
//   room.threads  the operator.
//   room.resolve  the operator: answers a question card (through its
//                 decision, which the handoff router turns into the answer)
//                 or closes a proposal / plan card.
// Any other caller — no bot binding and not the operator — is refused.

import fs from 'node:fs';
import { hasHiddenText, withoutHiddenText } from '../../../shared/botTextScan';
import { messageLink } from '../../../shared/messageLink';
import { getAppAsks } from '../../factory/appAsks';
import { tellAdded, tellNothing } from '../../factory/pageCards';
import { pageChangeShown } from '../../factory/pageWatch';
import { filesTurn, guestOfRunningWake, pageTurn, type GuestProvenance } from '../../factory/wakeTaint';
import { botCommandsEnabled } from '../../factory/botCommandRules';
import { botWorkRoots } from '../../factory/botWorkFolder';
import { decideConnectedRead, within, type ConnectedDecision } from '../../factory/connectedFolders';
import { crossesGuestBoundary } from '../../factory/guestWorkspaces';
import { linkedSources, noteCardAfterSearch, sourcesTurn } from '../../factory/botWeb';
import { getTaskLedger } from '../../deck/taskLedgerHost';
import { onlyAsks, searchWords } from '../../factory/roomSearchWords';
import { searchItems, type SavedFound } from '../../factory/savedSearch';
import { getSavedFrom } from '../../factory/savedFrom';
import { askOpenOf, getBotWorkItemStore, reconcileAsks } from '../../factory/botWorkItems';
import { noteFoldersShown, noteConversationSaved, conversationNotesUnsaved, saveConversationNotes, cardMarkNews, cardMarksAfter, cardMarksOf, conversationSignedIn, markConversation, markConversationSaved, noteWordsShown, routineWords, signedInRefusal, signedInStaysOut, conversationMarks, maybeSignedInNoted, conversationId } from '../../factory/conversationMarks';
import path from 'node:path';
import type { BotBinding, BotProfile, BotRole } from '../../../shared/bot';
import { isBotRole, isCoordinatorBot } from '../../../shared/bot';
import { GUEST_TURN_SURFACE_REFUSAL, SHARED_SURFACE, type BotToolName, type FactoryRefusal } from '../../../shared/botSurface';
import {
  isNothingNotice,
  nothingWords,
  BOT_POSTABLE_CARD_KINDS,
  GENERAL_THREAD,
  dmThreadId,
  ROOM_EVENT,
  ROOM_LIMITS,
  ROOM_RPC,
  isGuestSourcedCard,
  parseThreadId,
  taskOriginThread,
  type CardKind,
  type RoomCard,
  type RoomPostParams,
  type RoomReadParams,
  type RoomReadResult,
  type RoomResolveParams,
  type RoomSearchParams,
  type RoomSearchResult,
  type RoomThreadsParams,
  type ThreadId,
  type WorkOrigin,
  type WorkRecord,
  cardForBot,
} from '../../../shared/room';
import type { RpcContext } from '../../../shared/rpc';
import type { WakeItem } from '../../../shared/wake';
import type { Handoff } from '../../../shared/handoff';
import type { LedgerEntry } from '../../../shared/ledger';
import { GROUP_ROUND_LIMITS, silentAckEmoji, splitReaction } from '../../../shared/botGroupProtocol';
import { resolveThreadDecision } from '../../deck/deckDecisionStore';
import { botCwd, setBotRuntimePorts } from '../../factory/BotRuntime';
import { botResearchRoot } from '../../factory/botFolderPath';
import { getBotFileRecords } from '../../factory/botFileRecords';
import { registerFactoryRpcModule, type FactoryHostDeps, type FactoryModuleHandle, type FactoryRouter } from '../../factory/factoryHost';
import { getHandoffRouter } from '../../factory/handoffRouter';
import { redactStoredSecrets } from '../../factory/secretRedaction';
import { HUMAN_RETRY_WINDOW_MS } from '../../factory/wakeQueue';
import {
  ROOMS_DIRNAME,
  RoomWriter,
  botThreadRefusal,
  capBody,
  getRoomWriter,
  isClientId,
  isGuestSourcedTurn,
  isRoomWorkspaceId,
  oneLine,
  resolveRoomPorts,
  routineRunNow,
  runningWake,
  runningWakeThread,
  sanitizeRefs,
  searchTerms,
  setRoomWriter,
  wakeReplyTo,
  isReadBack,
  botReadsEveryRoom,
  readsGroupChat,
  readBackKey,
  writeFactCards,
  writeBotHookCard,
  isWorkThread,
  fromBeforeStamp,
  knownClean,
  writesCleanIn,
  type HiddenThread,
  type RoomSearchPage,
  wakeOrdinals,
  emitHumanCorrection,
  type FactoryRoomPorts,
  type HumanCorrection,
  type RunningWake,
  type RoomEventPayload,
} from '../../factory/roomWriter';
import { humanAddressee, parseMentions, postHumanMessage } from '../../factory/humanMessage';
import { parseResolution } from '../../factory/morningReport';
import { getRoomAttachmentStore, type RoomAttachmentStore } from '../../factory/roomAttachments';
import { parseRoomAttachments, type RoomAttachment } from '../../../shared/roomAttachments';
import { getRoomFileStore, type RoomFileStore } from '../../factory/roomFiles';
import { ROOM_FILE_LIMITS, type RoomFile } from '../../../shared/roomFiles';
import { getTaskFolderPorts, taskFolderKind } from '../../factory/taskFolderCleanup';
import { noteRoomCardChanged } from '../../phone/BotPromptPushFeed';

// The owner's messages (shared with the phone) live in factory/humanMessage.ts.
export { humanAddressee, postHumanMessage };


// ── Caller ─────────────────────────────────────────────────────────────────

export type FactoryCaller = { kind: 'bot'; bot: BotBinding } | { kind: 'operator' };

export function refusal<C extends string>(code: C, message: string): FactoryRefusal<C> {
  return { ok: false, code, message };
}

/** The caller of a factory handler: a validated bot binding or the operator,
 *  else a refusal. */
export function factoryCaller(ctx: RpcContext | undefined): FactoryCaller | FactoryRefusal<'not_bot'> {
  if (ctx?.bot) return { kind: 'bot', bot: ctx.bot };
  if (ctx?.operator === true) return { kind: 'operator' };
  return refusal('not_bot', 'this call needs a bot identity or the operator');
}

/** The tool is on the bot surface, for a binding whose role tag is one (a
 *  malformed binding holds nothing). */
export function botHasTool(bot: BotBinding, tool: BotToolName): boolean {
  return isBotRole(bot.role) && SHARED_SURFACE.tools.has(tool);
}

export { botReadsEveryRoom, readsGroupChat };

type HopRecord = Pick<Handoff, 'from' | 'to' | 'status' | 'opensThread' | 'openedIn' | 'threadId' | 'replyTo' | 'forHop' | 'turnHop' | 'askedAt'> & Partial<Pick<Handoff, 'attribution'>>;
type WorkPorts = { task: (id: string) => Pick<LedgerEntry, 'dispatch' | 'ownerWorkspaceId'> | null | undefined; handoff: (id: string) => HopRecord | null | undefined; /** What a card in General kept of it. */ kept?: (threadId: ThreadId) => WorkRecord | undefined };

/** Which conversation a hop said in General is of: its first hop's, over what
 *  each answers, or was sent in a turn on without naming it. That one may have
 *  been said in a thread of its own (a PR's, a group chat's). A hop that only
 *  came in another thread is no such one: naming General in its turn was the
 *  bot's own choice. Null when a hop on the way is gone. */
function generalOrigin(h: HopRecord, ports: WorkPorts): WorkOrigin | null {
  let hop = h;
  for (let n = 0; n < 32; n += 1) {
    const chain = hop.attribution?.chain ?? [];
    const before = hop.replyTo ?? hop.turnHop ?? hop.forHop ?? chain[chain.length - 1];
    if (!before) return hop.from.kind === 'bot' ? { from: hop.openedIn ?? (hop.opensThread === true ? GENERAL_THREAD : hop.threadId), ws: hop.from.workspaceId, ...(hop.askedAt !== undefined ? { at: hop.askedAt } : {}) } : null;
    const prior = ports.handoff(before);
    if (!prior) {
      // Gone: what a card in General kept of it, if one did.
      const kept = ports.kept?.(`handoff:${before}`);
      return kept?.from ? { from: kept.from, ...(kept.ws ? { ws: kept.ws } : {}), ...(kept.at !== undefined ? { at: kept.at } : {}), ...(kept.unsure ? { unsure: true } : {}) } : null;
    }
    if (!hop.replyTo && prior.threadId !== GENERAL_THREAD) return hop.from.kind === 'bot' ? { from: GENERAL_THREAD, ws: hop.from.workspaceId, ...(hop.askedAt !== undefined ? { at: hop.askedAt } : {}) } : null;
    hop = prior;
  }
  return null;
}

/** A bot's task or a handoff as the task ledger or the handoff router has it.
 *  Null where they have none, or not all it takes to tell. */
export function workRecord(threadId: ThreadId, ports: WorkPorts): WorkRecord | null {
  const id = threadId.slice(threadId.indexOf(':') + 1);
  if (threadId.startsWith('task:')) {
    const row = ports.task(id);
    const d = row?.dispatch;
    if (!row || d?.origin.kind !== 'bot') return null;
    // A row names no thread for one started in General: by a turn on a handoff
    // said there, it is of the conversation that came from.
    const thread = taskOriginThread(d.threadId);
    const hop = !thread && d.handoffId ? ports.handoff(d.handoffId) ?? null : undefined;
    const said = hop?.threadId === GENERAL_THREAD ? generalOrigin(hop, ports) : undefined;
    // A hop on the way is gone: a card that told of this one in General may have
    // kept where it came from.
    const kept = (hop === null || said === null) && d.handoffId ? ports.kept?.(`handoff:${d.handoffId}`) : undefined;
    if (kept?.from && !kept.unsure) return { ...kept, bots: d.origin.botId ? [d.origin.botId] : [] };
    return {
      bots: d.origin.botId ? [d.origin.botId] : [],
      ...(said ?? { from: thread ?? GENERAL_THREAD, ws: row.ownerWorkspaceId, ...(d.askedAt !== undefined ? { at: d.askedAt } : {}) }),
      // A hop on the way is gone: what its cards say counts before this.
      ...(hop === null || said === null ? { unsure: true as const } : {}),
    };
  }
  const h = threadId.startsWith('handoff:') ? ports.handoff(id) : null;
  if (!h) return null;
  // A refused one never reached its addressee.
  const bots = (h.status === 'refused' ? [h.from] : [h.from, h.to]).flatMap((p) => (p.kind === 'bot' ? [p.botId] : []));
  if (h.openedIn) return { bots, from: h.openedIn, ...(h.from.kind === 'bot' ? { ws: h.from.workspaceId } : {}), ...(h.askedAt !== undefined ? { at: h.askedAt } : {}) };
  // One that opened its thread from no 1:1 and no group chat was said in General.
  if (h.opensThread !== true && h.threadId !== GENERAL_THREAD) return { bots };
  const origin = generalOrigin(h, ports);
  return origin ? { bots, ...origin } : h.threadId === GENERAL_THREAD ? null : { bots };
}

function params(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

// ── Handlers ───────────────────────────────────────────────────────────────

export interface RoomHandlerDeps {
  writer: () => RoomWriter | null;
  ports: () => Partial<FactoryRoomPorts>;
  wmuxDir: () => string;
  /** The room's photo store. Default: the factory's. */
  attachments?: () => RoomAttachmentStore | null;
  /** The room's file store (bot cards' `files`). Default: the factory's. */
  files?: () => RoomFileStore | null;
  /** The folders a bot's `files` may come from. Default: botFileRoots. */
  fileRoots?: (bot: BotBinding) => Promise<BotFileRoots>;
  /** Tests: the check of a file in the folder whose new files started the turn. */
  readWatched?: (bot: BotBinding, source: string, folder: string) => Promise<ConnectedDecision>;
  /** The guest provenance of the bot's running wake. Default: wakeTaint.ts's
   *  tracker (guestOfRunningWake). */
  guestWake?: (botId: string) => GuestProvenance;
  /** Whether the bot's live conversation holds data from a signed-in task
   *  (none: yes). Default: conversationMarks.ts. */
  signedIn?: (botId: string) => boolean;
  /** What changed on the page a run is about. Default: pageWatch.ts. */
  pageChange?: typeof pageChangeShown;
}

/** Where a bot's `files` may come from, and what a relative path means. */
export interface BotFileRoots {
  /** Absolute folders taken as they are: the bot's repository (the owner's pick). */
  roots: string[];
  /** Folders main made for the bot (its own folder, its tasks' worktrees),
   *  each checked again right before a copy (ownedDir): one turned into a
   *  link while the task folders were listed is no root then. */
  owned?: Array<{ dir: string; parent: string }>;
  /** What a relative path is read from: its repository, else its work folder. */
  base?: string;
  /** Its work folder, whose files may put a mark on the post (botFileRecords.ts). */
  work?: string;
  /** Some of its task folders could not be listed (the daemon did not answer). */
  tasksUnread?: true;
}

/** A folder main made for a bot (its own folder, a task worktree) as a
 *  root: a real directory, not a link, whose real path is still inside the
 *  folder all such folders live in. A link put in its place points at
 *  someone else's files. */
function ownedDir(dir: string, parent: string): boolean {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const rel = path.relative(fs.realpathSync.native(parent), fs.realpathSync.native(dir));
    return !!rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/** The folders a bot's files may come from: its profile's repository (the
 *  owner's pick, taken as it is), its own folder (`factory/bots/<id>`), its
 *  research tasks' folders (`factory/research/<id>`), and the worktrees of the bot's own
 *  tasks (the ledger rows it started, by the folder the daemon's mission
 *  names). Another bot's or the owner's worktrees are never included, nor a
 *  worktree detached to the owner, nor a task whose row the ledger pruned. */
export async function botFileRoots(bot: BotBinding, deps: Pick<RoomHandlerDeps, 'ports' | 'wmuxDir'>): Promise<BotFileRoots> {
  let profile: BotProfile | null = null;
  try {
    profile = deps.ports().bots?.get(bot.botId) ?? null;
  } catch {
    profile = null;
  }
  const repo = profile?.repo?.repoPath && path.isAbsolute(profile.repo.repoPath) ? profile.repo.repoPath : undefined;
  const own = botCwd(deps.wmuxDir(), bot.botId);
  const work = profile?.folder?.path;
  const owned = [own, botResearchRoot(deps.wmuxDir(), bot.botId), ...(work ? [work] : [])]
    .map((dir) => ({ dir, parent: path.dirname(dir) }))
    .filter((o) => ownedDir(o.dir, o.parent));
  let tasksUnread = false;
  const folders = getTaskFolderPorts();
  if (folders) {
    const rows = folders.allRows().filter((r) => r.dispatch?.origin.kind === 'bot' && r.dispatch.origin.botId === bot.botId);
    const owners = [...new Set(rows.map((r) => r.ownerWorkspaceId))];
    for (const owner of owners) {
      const missions = await folders.missions(owner).catch(() => null);
      if (!missions) { tasksUnread = true; continue; }
      for (const row of rows) {
        if (row.ownerWorkspaceId !== owner) continue;
        const m = missions.get(row.id);
        if (m && m.detached !== true && taskFolderKind(m.folder, m.branch, bot.botId, folders.roots) === 'worktree'
          && ownedDir(m.folder, folders.roots.worktrees)) owned.push({ dir: m.folder, parent: folders.roots.worktrees });
      }
    }
  }
  return {
    roots: repo ? [repo] : [],
    ...(owned.length > 0 ? { owned } : {}),
    ...(repo ? { base: repo } : work && owned.some((o) => o.dir === work) ? { base: work } : {}),
    ...(work ? { work } : {}),
    ...(tasksUnread ? { tasksUnread: true as const } : {}),
  };
}

/** One path of a bot's `files` as the refusal names it. */
function fileLabel(index: number, value: string): string {
  return `files[${index}] ${JSON.stringify(value.length > 200 ? `${value.slice(0, 200)}…` : value)}`;
}

/** A file of the bot's work folder that holds outside text carries it into the
 *  post, and to whoever reads the file there: the conversation takes the mark
 *  first, and the card with it. False: it could not be saved. */
async function markFromFile(botId: string, work: string, source: string, deps: RoomHandlerDeps): Promise<boolean> {
  // The owner removed it: no file is from there.
  if (!fs.existsSync(work)) return true;
  try {
    const root = fs.realpathSync.native(work);
    const real = fs.realpathSync.native(source);
    const rel = path.relative(root, real);
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return true;
    const records = getBotFileRecords(deps.wmuxDir());
    const from = records.foldersIn(botId, root, real);
    if (from) await noteConversationSaved(botId, ['connectedRead'], from);
    if (records.fileMarks(botId, root, rel, real)) await markConversationSaved(botId, 'tainted');
    return true;
  } catch {
    return false;
  }
}

/** A post's file in the folder whose new files started the turn: under the
 *  rules of a Read there. */
async function readWatched(bot: BotBinding, source: string, folder: string, deps: RoomHandlerDeps): Promise<ConnectedDecision> {
  const profile = (): BotProfile | null => deps.ports().bots?.get(bot.botId) ?? null;
  const f = profile()?.connected?.find((c) => c.path === folder);
  if (!f) return { ok: false, reason: 'the owner disconnected that folder' };
  const work = profile()?.folder?.path;
  return decideConnectedRead('Read', { file_path: source }, f, {
    botId: bot.botId, records: getBotFileRecords(deps.wmuxDir()), now: () => profile()?.connected ?? [],
    closed: () => [...(work ? [path.dirname(work)] : []), ...botWorkRoots(undefined, undefined, deps.wmuxDir())], enabled: () => botCommandsEnabled(bot.botId),
  });
}

/** Copy the files a bot named into the room's file store, all or none. `only`:
 *  new files started the turn, so they come from that folder or the bot's work
 *  folder. */
async function copyBotFiles(
  bot: BotBinding,
  paths: readonly string[],
  deps: RoomHandlerDeps,
  only: { folder: string | null } | null,
): Promise<{ ok: true; files: RoomFile[]; store: RoomFileStore } | FactoryRefusal<'file' | 'not_started'>> {
  const store = deps.files ? deps.files() : getRoomFileStore();
  if (!store) return refusal('not_started', 'the room\'s file store is not running yet');
  const all = await (deps.fileRoots ? deps.fileRoots(bot) : botFileRoots(bot, deps));
  const where: BotFileRoots = only
    ? { roots: [], owned: (all.owned ?? []).filter((o) => o.dir === all.work), base: only.folder ?? all.work, work: all.work }
    : all;
  const files: RoomFile[] = [];
  for (const [index, given] of paths.entries()) {
    let source: string | null = path.isAbsolute(given) ? given : where.base ? path.resolve(where.base, given) : null;
    if (!source) {
      store.remove(bot.workspaceId, files.map((f) => f.id));
      return refusal('file', `${fileLabel(index, given)}: a relative path is read from your repository or work folder, and you have none; give an absolute path`);
    }
    source = path.normalize(source);
    const watched = only?.folder && within(only.folder, source) ? only.folder : null;
    if (watched) {
      const d = await (deps.readWatched ?? ((b, s, f) => readWatched(b, s, f, deps)))(bot, source, watched);
      if (!d.ok) {
        store.remove(bot.workspaceId, files.map((f) => f.id));
        return refusal('file', `${fileLabel(index, given)}: ${d.reason}. Nothing was posted.`);
      }
      source = String(d.input.file_path);
    }
    // Checked again here, with nothing awaited before the copy.
    const roots = watched ? [watched] : [...where.roots, ...(where.owned ?? []).filter((o) => ownedDir(o.dir, o.parent)).map((o) => o.dir)];
    const r = store.copyIn(bot.workspaceId, source, roots);
    if (r.ok && where.work && !(await markFromFile(bot.botId, where.work, source, deps))) {
      store.remove(bot.workspaceId, [...files.map((f) => f.id), r.file.id]);
      return refusal('file', `${fileLabel(index, given)}: the mark this file puts on the conversation could not be saved; try again. Nothing was posted.`);
    }
    if (!r.ok) {
      store.remove(bot.workspaceId, files.map((f) => f.id));
      if (only && r.reason === 'outside') return refusal('file', `${fileLabel(index, given)}: in a turn that new files started, a post takes files only from ${only.folder ? JSON.stringify(only.folder) : 'their folder'} and your work folder. Nothing was posted.`);
      const unread = r.reason === 'outside' && where.tasksUnread ? ' (your task folders could not be listed just now; try again)' : '';
      return refusal('file', `${fileLabel(index, given)}: ${r.message}${unread}. Nothing was posted.`);
    }
    files.push(r.file);
  }
  return { ok: true, files, store };
}

/** The operator's stored photos, undefined for none, null when one is not a
 *  file of this room's store of the size the record says. */
function operatorPhotos(value: unknown, workspaceId: string, deps: RoomHandlerDeps): RoomAttachment[] | undefined | null {
  if (value === undefined) return undefined;
  const parsed = parseRoomAttachments(value);
  if (!parsed || !Array.isArray(value) || parsed.length !== value.length) return null;
  const store = deps.attachments ? deps.attachments() : getRoomAttachmentStore();
  if (!store) return null;
  return parsed.every((a) => store.size(workspaceId, a.id) === a.bytes) ? parsed : null;
}

function notStarted(): FactoryRefusal<'not_started'> {
  return refusal('not_started', 'rooms are not running yet');
}

export async function handleRoomPost(raw: unknown, ctx: RpcContext | undefined, deps: RoomHandlerDeps): Promise<unknown> {
  const caller = factoryCaller(ctx);
  if ('ok' in caller) return caller;
  const writer = deps.writer();
  if (!writer) return notStarted();
  const p = params(raw) as Partial<RoomPostParams> & { workspaceId?: unknown; to?: unknown };
  // The canonical spelling of the thread named (one PR is one thread).
  const namedThread = p.threadId === undefined ? undefined : parseThreadId(p.threadId);
  if (namedThread === null) return refusal('invalid', 'threadId is not a thread id');
  if (typeof p.title !== 'string' || !oneLine(p.title, ROOM_LIMITS.TITLE_MAX)) return refusal('invalid', 'title is required');
  if (p.body !== undefined && (typeof p.body !== 'string' || p.body.length > ROOM_LIMITS.CARD_BODY_MAX)) {
    return refusal('invalid', `body must be text of at most ${ROOM_LIMITS.CARD_BODY_MAX} characters`);
  }
  // The owner answers these on the card.
  if ((p.kind === 'proposal' || p.kind === 'plan') && hasHiddenText(`${p.title}\n${p.body ?? ''}`)) return refusal('invalid', `a ${p.kind} holds no characters that do not show: write it again without them`);
  if (p.clientPostId !== undefined && !isClientId(p.clientPostId)) return refusal('invalid', 'clientPostId is not a valid key');
  if (p.replyTo !== undefined && (typeof p.replyTo !== 'string' || !p.replyTo)) return refusal('invalid', 'replyTo is not a card id');
  if (p.readBack !== undefined && typeof p.readBack !== 'boolean') return refusal('invalid', 'readBack is not a boolean');
  if (p.nothing !== undefined && typeof p.nothing !== 'boolean') return refusal('invalid', 'nothing is not a boolean');
  const ports = deps.ports();
  const refs = sanitizeRefs(p.refs);
  // Whom a card is for is main's to settle (mentions below), never a ref;
  // nor is the request a thread answers (main links it on the opening hop).
  if (refs) { delete refs.botIds; delete refs.botId; delete refs.requestCardId; }
  const mentions = p.mentions === undefined ? undefined : parseMentions(p.mentions);
  if (mentions === null) return refusal('invalid', `mentions must be at most ${ROOM_LIMITS.MENTIONS_MAX} bot ids`);

  const filePaths = (p as { files?: unknown }).files;

  if (caller.kind === 'bot') {
    const bot = caller.bot;
    if (!botHasTool(bot, 'room_post')) return refusal('surface', 'room_post is not on the bot surface');
    if (filePaths !== undefined && (!Array.isArray(filePaths) || filePaths.some((f) => typeof f !== 'string' || !f || f.length > 4096))) {
      return refusal('invalid', 'files must be a list of file paths');
    }
    if (Array.isArray(filePaths) && filePaths.length > ROOM_FILE_LIMITS.PER_CARD) {
      return refusal('invalid', `a card carries at most ${ROOM_FILE_LIMITS.PER_CARD} files; this one names ${filePaths.length}`);
    }
    if (!(BOT_POSTABLE_CARD_KINDS as readonly unknown[]).includes(p.kind)) {
      return refusal('card_kind', `a bot posts one of: ${BOT_POSTABLE_CARD_KINDS.join(', ')}`);
    }
    if (p.workspaceId !== undefined && p.workspaceId !== bot.workspaceId) {
      return refusal('cross_workspace', 'a bot posts into its own workspace\'s room');
    }
    // Main pins the thread: the one named, else the running wake's. Another
    // bot's 1:1 is named only from the wake running in it; a group chat's
    // thread by its members, or from the wake running in it. A bot woken in
    // a thread opened for a dispatch that names the conversation the
    // dispatch was said in posts in the opened thread (postThread).
    const wakeThread = runningWakeThread(ports, bot.botId);
    const pinned = getHandoffRouter()?.postThread(bot.botId, namedThread) ?? namedThread;
    const threadRefused = botThreadRefusal(ports, bot, pinned, writer);
    if (threadRefused) return refusal('invalid', threadRefused);
    const threadId = pinned ?? wakeThread ?? GENERAL_THREAD;
    const wake = runningWake(ports, bot.botId);
    // Before the signed-in rule, whose refusal has the message offered again.
    const noReadBack = p.readBack === true ? readBackRefusal(ports, bot, wake?.readBack, threadId, (deps.signedIn ?? conversationSignedIn)(bot.botId) !== false) : null;
    if (noReadBack) return refusal('not_now', noReadBack);
    const readBack = p.readBack === true ? wake?.readBack : undefined;
    // What a signed-in task read stays in this conversation: it is told to
    // the owner in the bot's own 1:1, and to no other bot.
    if ((deps.signedIn ?? conversationSignedIn)(bot.botId) !== false) {
      if (threadId !== dmThreadId(bot.botId)) return refusal('not_now', signedInRefusal('post outside your 1:1 with the owner', bot.botId));
      if (mentions?.some((m) => m !== bot.botId)) return refusal('not_now', signedInRefusal('mention another bot', bot.botId));
    }
    // A bot on My Hermes (a `room-post` token) talks with the owner one to
    // one: it posts in its own 1:1 only and mentions no other bot.
    if (ctx?.botSurface === 'room-post') {
      if (threadId !== dmThreadId(bot.botId)) return refusal('not_now', `a bot on My Hermes posts only in its 1:1 with the owner (thread_id "dm:${bot.botId}")`);
      if (mentions?.some((m) => m !== bot.botId)) return refusal('not_now', 'a bot on My Hermes mentions no other bot');
    }
    // New files or a changed page started this turn: what a name or a page asks
    // for reaches the owner alone.
    const newFiles = filesTurn(bot.botId);
    const by = newFiles ? 'new files' : pageTurn(bot.botId) ? 'a changed page' : null;
    // Nor does it put a page's words to the owner as something to approve.
    // A card before the end would count as the news (pageToldBy).
    if (by === 'a changed page' && p.kind !== 'report' && p.nothing !== true) return refusal('card_kind', 'in a turn that a changed page started you post one report, at the end, with what changed (or nothing: true when none of it is for the owner); the owner can ask you for more in your chat');
    if (by === 'a changed page' && Array.isArray(filePaths) && filePaths.length > 0) return refusal('not_now', 'in a turn that a changed page started a card takes no files: say it in the card; the owner can ask you for a file in your chat');
    if (by) {
      if (threadId !== dmThreadId(bot.botId)) return refusal('not_now', `in a turn that ${by} started you post only in your 1:1 with the owner (thread_id "dm:${bot.botId}")`);
      if (mentions?.some((m) => m !== bot.botId)) return refusal('not_now', `in a turn that ${by} started you mention no other bot`);
    }
    // Decided now, before the file copy waits: the card keeps its wake's
    // provenance even if that wake ends meanwhile.
    const fromGuest = isGuestSourcedTurn(bot.botId);
    const asked = cardMarksOf(bot.botId);
    const cleanIn = (): string | null => writesCleanIn(deps.ports().bots?.get(bot.botId));
    const cleanFrom = cleanIn();
    const routineRun = routineRunNow(bot.botId) ?? null;
    if (p.nothing === true) {
      if (!withoutHiddenText(p.title).trim() || p.body || (Array.isArray(filePaths) && filePaths.length > 0) || (mentions?.length ?? 0) > 0) return refusal('invalid', 'with nothing: true you give one line in title, and no body, files or mentions');
      if (by !== 'a changed page' || routineRun?.dueAt === undefined) return refusal('not_now', 'nothing: true is only for a run that a changed page started; post what you have to say without it');
      const said = writer.find(bot.workspaceId, (c) => isNothingNotice(c) && c.routineRun?.wakeId === routineRun.wakeId, { guests: true });
      if (said) return { ok: true, card: cardForBot(said), duplicate: true };
      // The page may have talked the bot into it: the owner can see what changed.
      const change = (deps.pageChange ?? pageChangeShown)(routineRun.routineId, routineRun.dueAt);
      if (!change) return refusal('not_now', 'wmux cannot show the owner what changed beside this: post one report that says it');
      if (change.word !== undefined) return refusal('not_now', `the owner waits for ${JSON.stringify(change.word)} on this page and nothing else, so this is for them: post one report that says it`);
      if (change.unseen) return refusal('not_now', 'not all of what changed was shown to you, so you cannot tell that nothing is for the owner: post one report that says what you saw, and that there is more');
      const r = tellNothing(writer, bot, routineRun, p.title, change, { marks: cardMarksAfter(bot.botId, asked) ?? null, origin: fromGuest ? 'guest' : 'clean' });
      if (!r) return refusal('not_now', 'this run has no change to answer');
      return r.ok ? { ...r, card: cardForBot(r.card) } : r;
    }
    const turn = sourcesTurn(bot.botId);
    const clientPostId = readBack ? readBackKey(readBack.wakeId) : p.clientPostId ?? wakeOrdinals.next(wake, 'post');
    // A card the bot names no parent for answers the owner message its wake
    // is about, when it lands in that message's thread. A post moved to the
    // opened thread drops the parent it named in the conversation.
    const replyTo = (pinned === namedThread ? p.replyTo : undefined) ?? wakeReplyTo(writer, wake, bot.workspaceId, threadId);
    const { valid, dropped } = settleMentions(ports, bot, mentions ?? [], fromGuest);
    // Files are copied once per post: a repeat whose card is up keeps that
    // card's files and reads nothing (the task folder may be gone by then).
    const prior = clientPostId ? writer.find(bot.workspaceId, (c) => c.clientPostId === clientPostId, { guests: true }) : null;
    // A group chat's round (shared/botGroupProtocol.ts): what follows the
    // owner's message there holds a few bot cards, so bots that keep
    // answering each other stop. A repeat of a posted card is no new line.
    const roundFull = prior ? null : groupRoundRefusal(writer, ports, bot, threadId);
    if (roundFull) return refusal('not_now', roundFull);
    const groupTurn = !prior && inGroupRound(ports, bot, threadId);
    let copied: { files: RoomFile[]; store: RoomFileStore } | null = null;
    if (Array.isArray(filePaths) && filePaths.length > 0 && !prior) {
      // Files come from the repository or a worker's folder: not in a wake
      // not known clean.
      if (fromGuest) return refusal('not_now', `files: ${GUEST_TURN_SURFACE_REFUSAL}`);
      const c = await copyBotFiles(bot, filePaths as string[], deps, newFiles);
      if (!c.ok) return c;
      copied = c;
    }
    const sources = prior || readBack || sourcesTurn(bot.botId) !== turn ? undefined : linkedSources(bot.botId, `${p.title}\n${p.body ?? ''}`);
    const r = writer.post({
      workspaceId: bot.workspaceId,
      threadId,
      kind: p.kind as CardKind,
      actor: { kind: 'bot', workspaceId: bot.workspaceId, botId: bot.botId },
      title: p.title,
      ...(p.body ? { body: p.body } : {}),
      ...(refs || valid.length > 0 ? { refs: { ...(refs ?? {}), ...(valid.length > 0 ? { botIds: valid } : {}) } } : {}),
      ...(p.kind === 'proposal' || p.kind === 'plan' ? { state: 'open' as const } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(clientPostId ? { clientPostId } : {}),
      ...(copied ? { files: copied.files } : {}),
      ...(sources ? { sources } : {}),
      origin: fromGuest ? 'guest' as const : 'clean' as const,
      marks: cardMarksAfter(bot.botId, asked) ?? null,
      // Before the wait and after it, in one conversation.
      clean: !fromGuest && cleanFrom !== null && cleanFrom === cleanIn(),
      routineRun,
      ...(groupTurn ? { groupTurn: true as const } : {}),
    });
    // Copies no card took (a refused post, or one that found its card) go.
    if (copied) {
      const kept = new Set((r.ok ? r.card.files ?? [] : []).map((f) => f.id));
      const orphans = copied.files.filter((f) => !kept.has(f.id)).map((f) => f.id);
      if (orphans.length > 0) copied.store.remove(bot.workspaceId, orphans);
    }
    if (!r.ok) return r;
    if (readBack) saidBack.set(bot.botId, runKey(readBack));
    // Web sources go to the answer.
    if (!r.duplicate && !readBack && sourcesTurn(bot.botId) === turn) noteCardAfterSearch(bot.botId, { workspaceId: r.card.workspaceId, id: r.card.id }, sources !== undefined);
    // A repeat brings back the words of an earlier attempt.
    if (r.duplicate) markReader(bot.botId, [r.card]);
    const answer = {
      ...r, card: cardForBot(r.card),
      ...(readBack && r.duplicate ? { message: 'An earlier run of this turn said it back on this card, so nothing new was posted. Post the result without read_back.' } : {}),
    };
    // The card's own addressees wake (a repeat of the post routes the same
    // ones again, which the router answers from its records: no bot wakes
    // twice for one card).
    const named = r.card.actor.kind === 'bot' && r.card.actor.botId === bot.botId ? r.card.refs?.botIds ?? [] : [];
    // A repeat routes again only within the retry window, while the router
    // still holds the card's handoffs; an older repeat wakes nobody.
    const stale = r.duplicate === true && Date.now() - r.card.at > HUMAN_RETRY_WINDOW_MS;
    if (named.length === 0 || stale) return dropped.length > 0 ? { ...answer, droppedMentions: dropped } : answer;
    const router = getHandoffRouter();
    const routed = router
      ? router.mention(bot, r.card, named).map(({ botId, result }) => (result.ok
        ? { botId, ok: true as const, handoffId: result.handoffId, ...(result.duplicate ? { duplicate: true as const } : {}) }
        : { botId, ok: false as const, code: result.code, message: result.message }))
      : named.map((botId) => ({ botId, ok: false as const, code: 'not_started', message: 'handoffs are not running yet' }));
    return { ...answer, mentions: routed, ...(dropped.length > 0 ? { droppedMentions: dropped } : {}) };
  }

  // The operator: a human message.
  if (p.kind !== undefined && p.kind !== 'human') return refusal('card_kind', 'the owner posts human cards');
  if (filePaths !== undefined) return refusal('invalid', 'files are attached by bots; the owner sends photos');
  if (!isRoomWorkspaceId(p.workspaceId)) return refusal('invalid', 'workspaceId is required');
  if (p.to !== undefined && !isBotRole(p.to)) return refusal('invalid', 'to is not a bot role');
  // Photos the renderer's room bridge already copied into the room's store
  // (room.handler.ts postWithPhotos): read for the operator only, and each
  // must be a stored file of this room of that size.
  const photos = ctx?.operator === true ? operatorPhotos((p as { attachments?: unknown }).attachments, p.workspaceId, deps) : undefined;
  if (photos === null) return refusal('invalid', 'attachments are not photos of this room');
  const posted = postHumanMessage(writer, ports, {
    workspaceId: p.workspaceId,
    ...(namedThread !== undefined ? { threadId: namedThread } : {}),
    title: p.title,
    ...(p.body ? { body: p.body } : {}),
    ...(refs ? { refs } : {}),
    ...(mentions && mentions.length > 0 ? { mentions } : {}),
    ...(p.to !== undefined ? { to: p.to as BotRole } : {}),
    ...(p.replyTo ? { replyTo: p.replyTo } : {}),
    ...(p.clientPostId ? { clientPostId: p.clientPostId } : {}),
    source: 'desktop',
    ...(photos ? { attachments: photos } : {}),
    // Told by the main window's composer only, like the photos.
    ...(ctx?.operator === true && (p as { learn?: unknown }).learn === true ? { learn: true as const } : {}),
  });
  // The owner hears "sent" once the wakes are on disk: a restart then still
  // runs them. A failed write is retryable with the same clientPostId (the
  // same card, its wakes queued once).
  if (posted.ok && posted.addressees?.some((a) => a.wakeId) && ports.wakes?.flush) {
    try {
      await ports.wakes.flush();
    } catch (err) {
      console.warn(`[factory] rooms: owner message wakes not on disk: ${String(err)}`);
      return { ok: false, code: 'write_failed', message: 'The message is posted, but its wakes could not be saved. Send it again.', card: posted.card, addressees: posted.addressees };
    }
  }
  return posted;
}

/** A bot's turn that ended with words but wrote no card of its own in its
 *  wake's thread since `since`: those words become its card there, through
 *  handleRoomPost as the bot (the same surface, thread, reply link and
 *  checks as a room_post). A conversation that holds data from a signed-in
 *  task answers in the bot's 1:1 instead. The first line is the title, the
 *  rest the body, capped as a card's. Call it while the wake still runs. */
export async function postTurnText(
  profile: Pick<BotProfile, 'id' | 'workspaceId' | 'role'>,
  item: Pick<WakeItem, 'id'> & Partial<Pick<WakeItem, 'reason'>>,
  text: string,
  since: number,
  deps: RoomHandlerDeps,
  /** The thread of a message added to the turn (BotRuntime.ts addNow), which
   *  may not be the wake's own. */
  addedIn?: ThreadId,
): Promise<unknown> {
  const writer = deps.writer();
  // Processed whole, then shortened into a title and a body. A reaction
  // marker is protocol, never words: a card here carries none.
  const trimmed = capBody(redactStoredSecrets(splitReaction(text).text)).trim();
  if (!writer || !trimmed) return null;
  // A conversation that holds data from a signed-in task answers in the
  // bot's own 1:1, where the owner sees it (room.post refuses any other).
  const signedIn = (deps.signedIn ?? conversationSignedIn)(profile.id) !== false;
  const threadId = signedIn ? dmThreadId(profile.id) : addedIn ?? runningWakeThread(deps.ports(), profile.id) ?? GENERAL_THREAD;
  // A card the bot wrote in this thread during the turn (a room_post, a
  // question, a handoff), or in an earlier attempt of the same wake (a
  // retried room_post returns that card), already answered: nothing more.
  // The instruction said back is no answer.
  const attemptKey = `wake:${item.id}:`;
  const byBot = (c: RoomCard): boolean => c.actor.kind === 'bot' && c.actor.botId === profile.id;
  if (item.reason?.kind === 'routine' && item.reason.page === true) {
    // Its card may have come before the news, and most closing words are only
    // "Done": under a card of the run they are a quiet line, unless that says
    // them already. With none they are the report.
    const plain = (t: string): string => t.replace(/\s+/g, ' ');
    const ofRun = (c: RoomCard): boolean => c.threadId === threadId && c.routineRun?.wakeId === item.id && (isNothingNotice(c) || byBot(c));
    if (writer.find(profile.workspaceId, (c) => ofRun(c) && plain(isNothingNotice(c) ? nothingWords(c) : `${c.title}\n${c.body ?? ''}`).includes(plain(trimmed)), { guests: true })) return null;
    if (writer.find(profile.workspaceId, ofRun, { guests: true })) return tellAdded(writer, { workspaceId: profile.workspaceId, botId: profile.id }, routineRunNow(profile.id), trimmed, { marks: cardMarksOf(profile.id) ?? null, origin: isGuestSourcedTurn(profile.id) ? 'guest' : 'clean' });
  } else if (writer.find(profile.workspaceId, (c) => c.threadId === threadId && byBot(c) && !isReadBack(c) && (c.at > since || c.clientPostId?.startsWith(attemptKey) === true), { guests: true })) return null;
  const nl = trimmed.indexOf('\n');
  const first = nl < 0 ? trimmed : trimmed.slice(0, nl);
  const line = oneLine(first, ROOM_LIMITS.CARD_BODY_MAX);
  const title = line.slice(0, ROOM_LIMITS.TITLE_MAX).trim();
  if (!title) return null;
  // A first line longer than a title keeps the whole text in the body.
  const body = line.length > title.length ? trimmed : (nl < 0 ? '' : trimmed.slice(nl + 1).trim());
  return handleRoomPost(
    { kind: item.reason?.kind === 'routine' && item.reason.page === true ? 'report' : 'status', title, ...(body ? { body } : {}), ...(signedIn || addedIn ? { threadId } : {}), clientPostId: `wake:${item.id}:text` },
    { origin: 'local', bot: { workspaceId: profile.workspaceId, botId: profile.id, role: profile.role } },
    deps,
  );
}

/** The run of a turn (its wake and when it began) in which each bot last said
 *  an instruction back. */
const saidBack = new Map<string, string>();
const runKey = (m: NonNullable<RunningWake['readBack']>): string => `${m.wakeId}@${m.since}`;

/** Why a post may not be the turn's read-back (RoomPostParams.readBack), or
 *  null: only the first for the owner's message to this bot alone that the
 *  turn works on, in its thread, where the bot may post, and no line of a group's
 *  round. A rerun of the turn may post it again and gets the first card. */
function readBackRefusal(ports: Partial<FactoryRoomPorts>, bot: BotBinding, said: RunningWake['readBack'], threadId: ThreadId, signedIn: boolean): string | null {
  if (!said || threadId !== said.threadId || inGroupRound(ports, bot, threadId) || (signedIn && threadId !== dmThreadId(bot.botId))) {
    return 'read_back is not for this turn or thread. Nothing was posted: go on with the work, and post its result without read_back.';
  }
  return saidBack.get(bot.botId) === runKey(said)
    ? 'you said it back already. Nothing was posted: go on with the work, and post its result without read_back.' : null;
}

/** Whether a bot's post in a thread is a line of a group chat's round
 *  (RoomCard.groupTurn): the poster is one of the group's bots, in a turn
 *  on the owner's message or another bot's mention there. A coordinator
 *  leads the group: its posts are no lines (its relays have their own
 *  caps), and neither is work a bot reports back on. */
export function inGroupRound(ports: Partial<FactoryRoomPorts>, bot: BotBinding, threadId: ThreadId): boolean {
  const kind = runningWake(ports, bot.botId)?.reasonKind;
  if (kind !== 'human' && kind !== 'mention') return false;
  try {
    if (!ports.groups?.byThread(bot.workspaceId, threadId)?.memberIds.includes(bot.botId)) return false;
    return !isCoordinatorBot(ports.bots?.get(bot.botId) ?? null);
  } catch {
    return false;
  }
}

/** Why a bot's post in a group chat's thread is past its round, or null:
 *  a line of the round (inGroupRound), once the round's lines since the
 *  owner's last message there reach GROUP_ROUND_LIMITS.LINES, or the
 *  poster's own reach LINES_PER_BOT. The round's caps are those of
 *  shared/botGroupProtocol.ts (see its header). Pure over the room. */
export function groupRoundRefusal(writer: RoomWriter, ports: Partial<FactoryRoomPorts>, bot: BotBinding, threadId: ThreadId): string | null {
  if (!inGroupRound(ports, bot, threadId)) return null;
  let lines = 0;
  let own = 0;
  let after = Date.now();
  const again = runningWake(ports, bot.botId)?.sentAgainAt;
  // A scan, newest first, that stops at the owner's last message there, or
  // at a quiet gap (GROUP_ROUND_LIMITS.QUIET_MS) before the next card.
  writer.find(bot.workspaceId, (c) => {
    if (c.threadId !== threadId) return false;
    if (after - c.at > GROUP_ROUND_LIMITS.QUIET_MS) return true;
    // The owner's message sent again opens a round of its own.
    if (again !== undefined && c.at < again) return true;
    after = c.at;
    if (c.kind === 'human' && c.actor.kind === 'human') return true;
    if (c.groupTurn === true && c.actor.kind === 'bot') {
      lines += 1;
      if (c.actor.botId === bot.botId) own += 1;
    }
    return false;
  }, { guests: true });
  if (lines >= GROUP_ROUND_LIMITS.LINES) {
    return `this group chat's round is full: its bots have posted ${GROUP_ROUND_LIMITS.LINES} cards since the owner's last message here. End the turn; the owner's next message opens a new round.`;
  }
  if (own >= GROUP_ROUND_LIMITS.LINES_PER_BOT) {
    return `you have posted ${GROUP_ROUND_LIMITS.LINES_PER_BOT} cards in this group chat since the owner's last message here. End the turn and leave the rest to the others.`;
  }
  return null;
}

/** A bot's turn on a group chat's card ended (the owner's message there,
 *  or another bot's mention there): a `[[react:…]]` in its closing text is
 *  its reaction on that card, and the words left are posted as postTurnText
 *  posts them (an owner message addressed to it). A turn that leaves no
 *  card of the bot's in that thread leaves its acknowledgement there
 *  instead (shared/botGroupProtocol.ts). A reaction is UI data on the card:
 *  it writes no fact and wakes no bot. A conversation that holds signed-in
 *  data or an outside guest's words passes no pick of its own on: it only
 *  acknowledges. False when the wake is about no group chat's card; the
 *  caller then goes on as before. Call it while the wake still runs. */
export async function endGroupTurn(
  profile: Pick<BotProfile, 'id' | 'workspaceId' | 'role'>,
  item: Pick<WakeItem, 'id' | 'reason'>,
  text: string,
  since: number,
  deps: RoomHandlerDeps,
): Promise<boolean> {
  const r = item.reason;
  const cardId = r.kind === 'human' ? r.clientMessageId : r.kind === 'mention' ? r.cardId : undefined;
  const writer = deps.writer();
  const card = cardId && writer ? writer.get(profile.workspaceId, cardId) : null;
  if (!writer || !card) return false;
  let group: ReturnType<NonNullable<FactoryRoomPorts['groups']>['byThread']> = null;
  try {
    group = deps.ports().groups?.byThread(profile.workspaceId, card.threadId) ?? null;
  } catch {
    group = null;
  }
  if (!group?.memberIds.includes(profile.id)) return false;
  const { emoji, text: words } = splitReaction(text);
  // Words a room-wide wake ends on are a note to itself (BotRuntime.ts).
  if (r.kind === 'human' && r.roomWide !== true && words) await postTurnText(profile, item, words, since, deps);
  const ownPick = (deps.signedIn ?? conversationSignedIn)(profile.id) === false && !isGuestSourcedTurn(profile.id);
  if (emoji && ownPick) {
    writer.react(profile.workspaceId, card.id, { botId: profile.id, emoji });
    return true;
  }
  const attemptKey = `wake:${item.id}:`;
  const spoke = writer.find(profile.workspaceId, (c) => c.threadId === card.threadId
    && c.actor.kind === 'bot' && c.actor.botId === profile.id
    && !isReadBack(c) && (c.at > since || c.clientPostId?.startsWith(attemptKey) === true), { guests: true });
  if (!spoke) writer.react(profile.workspaceId, card.id, { botId: profile.id, emoji: silentAckEmoji(profile.id, card.id), ack: true });
  return true;
}

/** A bot card's mentions split into the bots that wake (existing, enabled,
 *  not the poster) and the rest, each with why. Pure over the directory. */
export function settleMentions(
  ports: Partial<FactoryRoomPorts>,
  poster: BotBinding,
  mentions: readonly string[],
  /** The post comes from a wake not known clean of a guest's words: it
   *  names only bots of the poster's own workspace. */
  fromGuest = false,
): { valid: string[]; dropped: Array<{ botId: string; reason: 'self' | 'not_enabled' | 'other_workspace' }> } {
  const valid: string[] = [];
  const dropped: Array<{ botId: string; reason: 'self' | 'not_enabled' | 'other_workspace' }> = [];
  for (const botId of mentions) {
    if (botId === poster.botId) {
      dropped.push({ botId, reason: 'self' });
      continue;
    }
    let bot: ReturnType<FactoryRoomPorts['bots']['get']> = null;
    try {
      bot = ports.bots?.get(botId) ?? null;
    } catch {
      bot = null;
    }
    if (!bot || !bot.enabled) dropped.push({ botId, reason: 'not_enabled' });
    // Layer 2: a post not known clean names its own workspace's bots only.
    else if (fromGuest && bot.workspaceId !== poster.workspaceId) dropped.push({ botId, reason: 'other_workspace' });
    // The island: either side a guest workspace means the same workspace.
    else if (crossesGuestBoundary(poster.workspaceId, bot.workspaceId)) dropped.push({ botId, reason: 'other_workspace' });
    else valid.push(botId);
  }
  return { valid, dropped };
}

/** The room a read / threads call may see, or a refusal. */
function readableWorkspace(
  caller: FactoryCaller,
  requested: unknown,
  tool: BotToolName | null,
  ports: Partial<FactoryRoomPorts>,
): string | FactoryRefusal {
  if (caller.kind === 'operator') {
    return isRoomWorkspaceId(requested) ? requested : refusal('invalid', 'workspaceId is required');
  }
  const bot = caller.bot;
  if (tool && !botHasTool(bot, tool)) return refusal('surface', `${tool} is not on the bot surface`);
  if (requested === undefined || requested === bot.workspaceId) return bot.workspaceId;
  if (!botReadsEveryRoom(ports, bot.botId)) return refusal('cross_workspace', 'a bot reads its own workspace\'s room; another room is a Coordinator\'s read');
  if (!isRoomWorkspaceId(requested)) return refusal('invalid', 'workspaceId is not a workspace id');
  // A Coordinator never reads a guest workspace's room (guestWorkspaces.ts).
  if (crossesGuestBoundary(bot.workspaceId, requested)) return refusal('cross_workspace', 'a guest workspace\'s room is read only from inside it');
  return requested;
}

/** Why a bot does not read a thread it names (RoomWriter.threadHidden). */
const NO_WORK = 'nothing to read there: there is no such work, or another bot\'s 1:1 or a group chat started it and you take no part in it';
const NOT_YOURS: Readonly<Record<Exclude<HiddenThread, 'work'>, string>> = {
  dm: 'another bot\'s 1:1 with the owner is read only by that bot',
  group: 'a group chat is read only by the bots in it',
};

export function handleRoomRead(raw: unknown, ctx: RpcContext | undefined, deps: RoomHandlerDeps): unknown {
  const caller = factoryCaller(ctx);
  if ('ok' in caller) return caller;
  const writer = deps.writer();
  if (!writer) return notStarted();
  const p = params(raw) as Partial<RoomReadParams>;
  const ws = readableWorkspace(caller, p.workspaceId, 'room_read', deps.ports());
  if (typeof ws !== 'string') return ws;
  const threadId = p.threadId === undefined ? null : parseThreadId(p.threadId);
  if (p.threadId !== undefined && !threadId) return refusal('invalid', 'threadId is not a thread id');
  const turnThread = caller.kind === 'bot' && ws === caller.bot.workspaceId ? runningWakeThread(deps.ports(), caller.bot.botId) : null;
  if (caller.kind === 'bot' && threadId) {
    const hidden = writer.threadHidden(ws, threadId, caller.bot.botId, turnThread);
    // Its own cards it reads anywhere, and what called it into a group chat.
    if (hidden && hidden !== 'work' && writer.find(ws, (c) => c.threadId === threadId, { dmReader: caller.bot.botId, turnThread }) === null) return refusal('not_yours', NOT_YOURS[hidden]);
    // Work of others is as work that does not exist.
    if (hidden === 'work' || (isWorkThread(threadId) && threadId !== turnThread && !writer.workStands(ws, threadId))) return refusal('not_yours', NO_WORK);
  }
  if (p.markThroughSeq !== undefined) {
    if (caller.kind !== 'operator') return refusal('operator_only', 'only the owner records a read position');
    if (!threadId || typeof p.markThroughSeq !== 'number') return refusal('invalid', 'markThroughSeq needs a threadId and a seq');
    writer.markRead(ws, threadId, p.markThroughSeq);
  }
  // An external guest's cards are outside text. The owner always sees them;
  // a bot only in a wake an external guest's message started (or one
  // derived from it), which is guest-sourced from its start: a clean wake
  // never reads them (wakeTaint.ts).
  let guests = caller.kind === 'operator';
  if (caller.kind !== 'operator' && p.includeGuest === true) {
    if ((deps.guestWake ?? guestOfRunningWake)(caller.bot.botId) !== true) {
      return refusal('not_guest_wake', 'guest cards are read only in a wake an external guest\'s message started');
    }
    guests = true;
  }
  const page = writer.read(ws, {
    ...(threadId ? { threadId } : {}),
    ...(typeof p.sinceSeq === 'number' ? { sinceSeq: p.sinceSeq } : {}),
    ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
    guests,
    // Owner-only cards (access requests): the owner's views only.
    owner: caller.kind === 'operator',
    ...(caller.kind === 'bot' ? { dmReader: caller.bot.botId, turnThread } : {}),
  });
  const brought = caller.kind === 'bot' && page.cards.some((c) => routineWords(caller.bot.botId, c.marks));
  if (caller.kind === 'bot') page.cards = markReader(caller.bot.botId, page.cards).map(cardForBot);
  const result: RoomReadResult = { ok: true, workspaceId: ws, threadId, ...page };
  if (caller.kind !== 'bot') return result;
  return brought ? onceMarked(caller.bot.botId, result) : onceNoted(caller.bot.botId, result);
}

/** Words a routine wrote after it went to the web, and outside text a search
 *  found, are handed to the bot's own conversation only once its mark is on
 *  disk. */
async function onceMarked<T>(botId: string, result: T, what = 'a routine of yours wrote some of these cards after it went to the web'): Promise<T | FactoryRefusal> {
  try {
    await markConversationSaved(botId, 'tainted');
    await saveConversationNotes(botId);
    return result;
  } catch (err) {
    console.warn(`[factory] a routine's cards not read by ${botId}: its conversation could not be saved: ${String(err)}`);
    return refusal('not_now', `${what}, and wmux could not save that this conversation reads them; try again`);
  }
}

/** Words from the owner's connected folders are handed to a conversation only
 *  once its note of them is on disk (conversationMarks.ts noteFoldersShown). */
function onceNoted<T>(botId: string, result: T): T | Promise<T | FactoryRefusal> {
  if (!conversationNotesUnsaved(botId)) return result;
  return saveConversationNotes(botId).then(() => result, (err: unknown) => {
    console.warn(`[factory] cards not read by ${botId}: its conversation could not be saved: ${String(err)}`);
    return refusal('not_now', 'some of these cards come from a conversation that read the owner\'s connected folders, and wmux could not save that this one reads them; try again');
  });
}

/** Set the marks reading these cards brings on the bot's conversation, before
 *  they are returned to it. */
function markReader<T extends Pick<RoomCard, 'marks'>>(botId: string, all: T[]): T[] {
  // A bot whose engine searches the web by itself reads none that hold a
  // signed-in task's data (webApart.ts).
  const cards = signedInStaysOut(botId) ? all.filter((c) => cardMarkNews(botId, c.marks) !== 'signedIn') : all;
  for (const c of cards) {
    const news = cardMarkNews(botId, c.marks);
    if (news) markConversation(botId, news);
    noteWordsShown(botId, c.marks);
  }
  return cards;
}

/** What a bot reads beside hits without their words, and beside a page that is
 *  not all it asked for; or nothing. */
function searchNote(left: boolean, signedIn: boolean, reached?: number | null, asksOnly = false, further = 0, saved?: string): { note?: string } {
  const lines = [
    ...(saved ? [saved] : []),
    ...(asksOnly ? ['These words only ask: search for words that the message itself would hold, a name or a thing.'] : []),
    ...(left ? ['Hits marked outside come without their words: search again with outside: true to get them; this conversation then counts as holding outside text.'] : []),
    ...(signedIn ? ['One of the hits may hold something from a signed-in app, so this conversation now counts as one that does.'] : []),
    ...(further > 0 ? [`${further === 1 ? 'The last hit is an older one that holds your words exactly as typed: it comes again in its own place' : `The last ${further} hits are older ones that hold your words exactly as typed: they come again in their own place`} on a later page.`] : []),
    ...(reached !== undefined ? [`${reached === null ? 'The time a search has is over' : `Searched back to ${new Date(reached).toISOString().slice(0, 10)} in the time a search has`}: pass nextBefore back as before for older cards.`] : []),
  ];
  return lines.length > 0 ? { note: lines.join(' ') } : {};
}

export function handleRoomSearch(raw: unknown, ctx: RpcContext | undefined, deps: RoomHandlerDeps): unknown {
  const caller = factoryCaller(ctx);
  if ('ok' in caller) return caller;
  const writer = deps.writer();
  if (!writer) return notStarted();
  const p = params(raw) as Partial<RoomSearchParams>;
  // A bot searches its own room only: unlike room.read, a Coordinator's
  // reach into other rooms does not extend to search.
  if (caller.kind === 'bot' && p.workspaceId !== undefined && p.workspaceId !== caller.bot.workspaceId) {
    return refusal('cross_workspace', 'a bot searches its own workspace\'s room only');
  }
  const ws = readableWorkspace(caller, p.workspaceId, 'room_search', deps.ports());
  if (typeof ws !== 'string') return ws;
  if (typeof p.query !== 'string' || p.query.length > ROOM_LIMITS.SEARCH_QUERY_MAX) {
    return refusal('invalid', `query is required, at most ${ROOM_LIMITS.SEARCH_QUERY_MAX} characters`);
  }
  const terms = searchTerms(p.query);
  if (terms.length === 0) return refusal('invalid', 'query has no words');
  if (terms.length > ROOM_LIMITS.SEARCH_TERMS_MAX) {
    return refusal('invalid', `query has more than ${ROOM_LIMITS.SEARCH_TERMS_MAX} distinct words`);
  }
  const from = { ...(typeof p.before === 'number' ? { before: p.before } : {}), ...(typeof p.limit === 'number' ? { limit: p.limit } : {}) };
  // An external guest's cards: the owner's views only (see handleRoomRead).
  if (caller.kind !== 'bot') return { ok: true, workspaceId: ws, ...writer.search(ws, terms, { ...from, guests: true, owner: true }) } satisfies RoomSearchResult;
  const { botId } = caller.bot;
  const conversation = conversationId(botId);
  const words = searchWords(p.query);
  // The saved ones are looked up as the answer is made, so that they are as
  // they stand then, and go with the first page alone.
  const answer = (page: RoomSearchPage) => searchAnswer(botId, conversation, ws, page, from.before === undefined ? savedFor(botId, ws, words, writer, deps) : {}, p.outside === true, onlyAsks(p.query as string));
  const search = (): RoomSearchResult | FactoryRefusal | Promise<RoomSearchResult | FactoryRefusal> => {
    const scan = writer.searchFor(botId, ws, words, { ...from, turnThread: () => runningWakeThread(deps.ports(), botId) });
    const first = scan.next();
    if (first.done) return answer(first.value);
    const paused = (async (): Promise<RoomSearchPage> => {
      for (;;) {
        await new Promise<void>((done) => { setImmediate(done); });
        const next = scan.next();
        if (next.done) return next.value;
      }
    })().finally(() => searching.delete(botId));
    searching.set(botId, paused.then(() => undefined, () => undefined));
    return paused.then((page) => (conversationId(botId) === conversation ? answer(page) : SEARCH_ENDED));
  };
  // One at a time for each bot.
  if (!searching.has(botId)) return search();
  return (async () => {
    while (searching.has(botId)) await searching.get(botId);
    return conversationId(botId) === conversation ? search() : SEARCH_ENDED;
  })();
}

/** The search of each bot that let others run and is not done yet. */
const searching = new Map<string, Promise<void>>();
/** The answer is for the conversation that asked. */
const SEARCH_ENDED = refusal('not_now', 'the conversation that asked for this search has ended');

/** What a search finds besides the chats. `folders`: where the words come from
 *  (savedFrom.ts). `says`: what the bot is told instead. */
interface SavedPage { found?: SavedFound[]; more?: boolean; folders?: string[] | null; says?: string }

/** The bot's own work items that hold the words. Only in a turn of its own: not
 *  in one a guest started, not in a look around, not in one that new files or a
 *  changed page started, and in none that cannot be told. */
function savedFor(botId: string, ws: string, words: ReturnType<typeof searchWords>, writer: RoomWriter, deps: RoomHandlerDeps): SavedPage {
  const wake = runningWake(deps.ports(), botId);
  if (!wake) return {};
  let guest: GuestProvenance;
  try { guest = (deps.guestWake ?? guestOfRunningWake)(botId); } catch { guest = 'unknown'; }
  if (guest !== false || wake.reasonKind === 'look' || filesTurn(botId) || pageTurn(botId)) return { says: 'In this turn only the chats are searched, not your work items.' };
  const file = getBotWorkItemStore()?.read(botId);
  if (!file) return { says: 'Your work items cannot be read now.' };
  const router = getHandoffRouter();
  const now = Date.now();
  // As the item tool gives them: one whose question was answered waits no more.
  reconcileAsks(file, askOpenOf({ handoff: (id) => (router ? router.get(id) : undefined) }), now);
  const page = searchItems(file.items, words, {
    now,
    // As the item tool has it (botWorkItemsModule.ts checkbackWake).
    checkback: wake.reasonKind === undefined || wake.reasonKind === 'checkback',
    cardOf: (askId) => { const id = router?.questionCard(askId); return id && writer.get(ws, id) ? id : null; },
  });
  return { ...page, folders: getSavedFrom(deps.wmuxDir()).of(botId, page.found.flatMap((f) => f.texts)) };
}

/** A page of hits as the bot gets it, its conversation marked first. */
function searchAnswer(botId: string, conversation: string | null, ws: string, page: RoomSearchPage, saved: SavedPage, outside: boolean, asksOnly: boolean): RoomSearchResult | Promise<RoomSearchResult | FactoryRefusal> {
  // A bot gets the words wmux holds to be clean (knownClean) and those from
  // before it kept track; others when it asks for them, or when its
  // conversation holds outside text already.
  const has = outside || conversationMarks(botId)?.tainted === true;
  const told = page.hits.filter((h) => has || !h.outside);
  const left = page.hits.filter((h) => !told.includes(h));
  const found = saved.found ?? [];
  const brought = has && (told.some((h) => h.outside) || found.some((f) => f.hit.outside));
  if (saved.folders) noteFoldersShown(botId, saved.folders);
  const apps = (): boolean => conversationSignedIn(botId) || maybeSignedInNoted(botId);
  const before = apps();
  markReader(botId, told);
  // A hit says that its words are there: one that may hold something from a
  // signed-in app marks as reading it does, also where they are left out, and
  // connected folders are noted.
  for (const h of left) noteWordsShown(botId, h.marks);
  markReader(botId, left.filter((h) => h.marks?.signedIn || h.marks?.maybeSignedIn));
  const { reached, further, ...rest } = page;
  const result: RoomSearchResult = {
    ok: true,
    workspaceId: ws,
    ...rest,
    hits: page.hits.map(({ marks: _marks, title, snippet, ...h }) => ({ ...h, link: messageLink(h.cardId), ...(told.some((x) => x.cardId === h.cardId) ? { title, snippet } : {}) })),
    ...(found.length > 0 ? { saved: found.map(({ hit: { title, snippet, ...h } }) => ({ ...h, ...(has || !h.outside ? { title, snippet } : {}) })) } : {}),
    ...(saved.more ? { moreSaved: true as const } : {}),
    ...searchNote(left.length > 0 || (!has && found.some((f) => f.hit.outside)), !before && apps(), reached, asksOnly && page.hits.length === 0 && found.length === 0, further, saved.says),
  };
  const given = brought ? onceMarked(botId, result, 'some of these hits hold text from outside') : onceNoted(botId, result);
  // Another conversation may have begun while the disk was waited for.
  return given instanceof Promise ? given.then((r) => (conversationId(botId) === conversation ? r : SEARCH_ENDED)) : given;
}

export function handleRoomThreads(raw: unknown, ctx: RpcContext | undefined, deps: RoomHandlerDeps): unknown {
  const caller = factoryCaller(ctx);
  if ('ok' in caller) return caller;
  if (caller.kind !== 'operator') return refusal('operator_only', 'room.threads is the operator\'s');
  const writer = deps.writer();
  if (!writer) return notStarted();
  const p = params(raw) as Partial<RoomThreadsParams>;
  if (!isRoomWorkspaceId(p.workspaceId)) return refusal('invalid', 'workspaceId is required');
  return { ok: true, workspaceId: p.workspaceId, threads: writer.threads(p.workspaceId) };
}

/** The correction an owner's answer to a bot's plan / proposal card makes:
 *  a decline or an edit (anything but an approval, as the plan's reader
 *  parses it). null for an approval or a card no bot wrote. Pure. */
export function resolutionCorrection(card: RoomCard, resolution: string): HumanCorrection | null {
  if (card.actor.kind !== 'bot' || (card.kind !== 'plan' && card.kind !== 'proposal')) return null;
  const answer = parseResolution(resolution);
  if (answer === 'approve') return null;
  const note = answer === 'edit' ? resolution.replace(/^\s*edit:/i, '') : '';
  return {
    workspaceId: card.workspaceId,
    botId: card.actor.botId,
    messageId: card.id,
    category: answer === 'decline'
      ? (card.kind === 'plan' ? 'plan-declined' : 'proposal-declined')
      : (card.kind === 'plan' ? 'plan-edited' : 'proposal-edited'),
    cardKind: card.kind,
    threadId: card.threadId,
    ...(note.trim() ? { note } : {}),
  };
}

/** Told when the operator closes a proposal / plan card (the roles that act
 *  on an approval subscribe). */
export type RoomCardResolvedListener = (ev: { workspaceId: string; card: RoomCard; resolution: string }) => void;
const resolvedListeners = new Set<RoomCardResolvedListener>();

export function onRoomCardResolved(fn: RoomCardResolvedListener): () => void {
  resolvedListeners.add(fn);
  return () => resolvedListeners.delete(fn);
}

export async function handleRoomResolve(raw: unknown, ctx: RpcContext | undefined, deps: RoomHandlerDeps): Promise<unknown> {
  const caller = factoryCaller(ctx);
  if ('ok' in caller) return caller;
  if (caller.kind !== 'operator') return refusal('operator_only', 'room.resolve is the operator\'s');
  const writer = deps.writer();
  if (!writer) return notStarted();
  const p = params(raw) as Partial<RoomResolveParams>;
  if (!isRoomWorkspaceId(p.workspaceId) || typeof p.cardId !== 'string') return refusal('invalid', 'workspaceId and cardId are required');
  const resolution = typeof p.resolution === 'string' ? p.resolution.trim() : '';
  if (!resolution) return refusal('invalid', 'resolution is required');
  const card = writer.get(p.workspaceId, p.cardId);
  if (!card) return refusal('not_found', `no card ${p.cardId}`);
  if (card.state !== 'open') return refusal('not_pending', 'the card is not open');
  // Its answers belong to its requests (access.decide), which close it.
  if (card.kind === 'access_request') return refusal('invalid', 'an access request is answered with access.decide');
  // Only its card, which shows every step, answers it.
  if (card.kind === 'folder_change') return refusal('invalid', 'a folder change is answered on its card on the computer');
  if (card.kind === 'question') {
    const decisionId = card.refs?.decisionId;
    if (!decisionId) return refusal('not_pending', 'the question has no decision');
    const resolved = await resolveThreadDecision(p.workspaceId, decisionId, resolution, { resolvedBy: 'human' }, deps.wmuxDir());
    if (!resolved) return refusal('not_pending', 'the question was answered already');
    // The router settles on the store's change notice too; waiting here
    // lets the caller read the closed card back.
    await getHandoffRouter()?.reconcile();
    return { ok: true, card: writer.get(p.workspaceId, p.cardId) ?? card };
  }
  const closed = writer.setState(p.workspaceId, card.id, 'resolved');
  if (!closed) return refusal('not_pending', 'the card is not open');
  writer.append({
    workspaceId: p.workspaceId,
    threadId: card.threadId,
    kind: 'fact',
    actor: { kind: 'human' },
    title: `Resolved: ${card.title}`,
    body: resolution,
    // The bot whose card it answers reads it wherever that card is.
    refs: { ...(card.refs?.handoffId ? { handoffId: card.refs.handoffId } : {}), ...(card.actor.kind === 'bot' ? { botId: card.actor.botId } : {}) },
    // It repeats the card's title: as guest-sourced as that card.
    ...(isGuestSourcedCard(card) ? { origin: 'guest' as const } : {}),
    ...(card.marks ? { marks: card.marks } : {}),
    clean: fromBeforeStamp(card) ? null : knownClean(card),
  });
  const correction = resolutionCorrection(closed, resolution);
  if (correction) emitHumanCorrection(deps.ports(), correction);
  for (const fn of resolvedListeners) {
    try {
      fn({ workspaceId: p.workspaceId, card: closed, resolution });
    } catch (err) {
      console.warn('[factory] rooms: card-resolved listener failed', err);
    }
  }
  return { ok: true, card: closed };
}

export function registerRoomHandlers(router: Pick<FactoryRouter, 'register'>, deps: RoomHandlerDeps): void {
  router.register(ROOM_RPC.post, (raw, ctx) => handleRoomPost(raw, ctx, deps));
  router.register(ROOM_RPC.read, async (raw, ctx) => handleRoomRead(raw, ctx, deps));
  router.register(ROOM_RPC.search, async (raw, ctx) => handleRoomSearch(raw, ctx, deps));
  router.register(ROOM_RPC.threads, async (raw, ctx) => handleRoomThreads(raw, ctx, deps));
  router.register(ROOM_RPC.resolve, (raw, ctx) => handleRoomResolve(raw, ctx, deps));
}

// ── Module ─────────────────────────────────────────────────────────────────

export function createRoomModule(
  deps: Pick<FactoryHostDeps, 'wmuxDir' | 'getMainWindow'>,
  resolve: () => Partial<FactoryRoomPorts> = resolveRoomPorts,
): FactoryModuleHandle {
  const offs: Array<() => void> = [];
  return {
    start() {
      if (getRoomWriter()) return;
      const writer: RoomWriter = new RoomWriter({
        dir: path.join(deps.wmuxDir(), 'factory', ROOMS_DIRNAME),
        readsGroup: (workspaceId, threadId, botId, at) => readsGroupChat(resolve(), workspaceId, threadId, botId, at),
        readsEveryRoom: (botId) => botReadsEveryRoom(resolve(), botId),
        workOf: (threadId) => workRecord(threadId, { task: (id) => getTaskLedger().get(id), handoff: (id) => getHandoffRouter()?.get(id), kept: (t) => writer.keptWork(t, true) }),
        emit: (payload: RoomEventPayload) => {
          const win = deps.getMainWindow();
          if (win && !win.isDestroyed()) win.webContents.send(ROOM_EVENT, payload);
          // The phone's copy of what bots are waiting on.
          noteRoomCardChanged(payload.card);
        },
      });
      setRoomWriter(writer);
      noteRoomCardChanged();
      getAppAsks()?.sweep();
      // The first sweep of the bots' stored files: it needs the writer to
      // know which files the kept cards still list.
      getRoomFileStore()?.sweep();
      setBotRuntimePorts({
        postTurnText: (profile, item, text, since, threadId) => postTurnText(profile, item, text, since, { writer: getRoomWriter, ports: resolve, wmuxDir: deps.wmuxDir }, threadId),
        endGroupTurn: (profile, item, text, since) => endGroupTurn(profile, item, text, since, { writer: getRoomWriter, ports: resolve, wmuxDir: deps.wmuxDir }),
      });
      const ports = resolve();
      if (ports.factLog) {
        offs.push(ports.factLog.subscribe((fact) => {
          const cards = writeFactCards(writer, fact, resolve().bots, (id) => getHandoffRouter()?.get(id), (id) => getTaskLedger().get(id));
          // A card that ends its thread's subject (a PR merged or closed, an
          // issue closed, a task done) closes that thread's open questions.
          for (const c of cards) if (c.closes) void getHandoffRouter()?.closeThreadQuestions(c.workspaceId, c.threadId).catch(() => undefined);
        }));
      }
      if (ports.botHooks) offs.push(ports.botHooks.subscribe((ev) => void writeBotHookCard(writer, ev, resolve().bots)));
      if (!ports.factLog) console.info('[factory] rooms: fact log not wired; rooms get no system cards');
    },
    dispose() {
      for (const off of offs.splice(0)) off();
      setRoomWriter(null);
    },
  };
}

registerFactoryRpcModule('rooms', (router, deps) => {
  registerRoomHandlers(router, { writer: getRoomWriter, ports: resolveRoomPorts, wmuxDir: deps.wmuxDir });
  return createRoomModule(deps);
});
