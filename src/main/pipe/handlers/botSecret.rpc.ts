// botSecret.* / botLogin.request — a bot asks the owner for a named secret
// or a login (shared/botSecret.ts), and the owner's side of both, registered
// with registerFactoryRpcModule (main/factory/factoryHost.ts).
//
// Who may call what (the handler is the gate):
//   botSecret.request  a bot: posts a `secret_request` card in its own room
//                      (refs.secretName, open) — the name and the bot's
//                      words, never a value. From a conversation that holds
//                      data from a signed-in task, in the bot's own 1:1
//                      only (conversationMarks.ts); so is a login card.
//   botSecret.list     a bot or the operator: names and use, never values.
//   botLogin.request   a bot: posts a `login_request` card (refs.label = the
//                      service; refs.url = a website's https login page).
// The owner's writes are main-window IPC only (BOT_SECRET_IPC, the main
// window's top frame), never a pipe RPC: storing or deleting a value, saying
// they do not have a key asked for, and completing a login card. Storing
// answers names and use only; the value goes from the modal to the store and
// nowhere else.

import os from 'node:os';
import path from 'node:path';
import { app as electronApp, ipcMain, type BrowserWindow } from 'electron';
import { BOT_EVENT } from '../../../shared/bot';
import { botSurfaceOf, type BotToolName, type FactoryRefusal } from '../../../shared/botSurface';
import type { BotBinding, BotProfile } from '../../../shared/bot';
import { getBotStore } from '../../factory/botStore';
import { keyHolders, stopKeyHolders } from '../../factory/vaultHolders';
import {
  BOT_SECRET_IPC,
  BOT_SECRET_LIMITS,
  BOT_SECRET_RPC,
  isBotSecretName,
  type BotSecretEntry,
  type LoginService,
  type KeyHoldersStopped,
} from '../../../shared/botSecret';
import { GENERAL_THREAD, dmThreadBot, dmThreadId, parseThreadId, type RoomCard, type ThreadId } from '../../../shared/room';
import type { RpcContext } from '../../../shared/rpc';
import { registerFactoryRpcModule, type FactoryHostDeps, type FactoryModuleHandle, type FactoryRouter } from '../../factory/factoryHost';
import {
  type RoomCardInput,
  getRoomWriter,
  isClientId,
  isRoomWorkspaceId,
  namesOthersThread,
  OTHERS_THREAD_REFUSAL,
  oneLine,
  resolveRoomPorts,
  runningWake,
  runningWakeThread,
  wakeOrdinals,
  wakeReplyTo,
  type FactoryRoomPorts,
  type RoomWriter,
} from '../../factory/roomWriter';
import { SecretStore, electronSecretCrypto, getSecretStore, setSecretStore, type SecretCrypto } from '../../factory/secretStore';
import { getKeyAsks } from '../../factory/keyAsk';
import { setSecretGrantSource } from '../../factory/secretGrants';
import { secretRefusalText } from '../../factory/vaultAccess';
import { SECRET_USES_DIRNAME, SecretUseLog, setSecretUseLog } from '../../factory/vaultLog';
import { isMainWindowSender } from '../../ipc/mainWindowSender';
import { getConnectorStore, isConnectionKey } from '../../factory/connectorStore';
import { GUEST_TURN_STARTS_NO_WORKERS, guestOfRunningWake, runningWakeAttended, runningWakeTainted, type GuestProvenance } from '../../factory/wakeTaint';
import { conversationSignedIn, conversationTainted, maybeSignedInNoted, signedInRefusal } from '../../factory/conversationMarks';
import { AppAsks, getAppAsks, setAppAsks } from '../../factory/appAsks';
import { AppCards, getAppCards, setAppCards } from '../../factory/appCards';
import { onBotHalted } from '../../factory/botHalts';
import { getBotRuntime } from '../../factory/BotRuntime';
import { AppRoutines, setAppRoutines } from '../../factory/appRoutines';
import { checkTurn, recordCost, recordTurn } from '../../factory/budget';
import { getRoutineStore } from '../../factory/routines';
import { isWakeStoppedByOwner } from '../../factory/factoryStop';
import { AppReader, type AppReaderBase } from '../../connectors/appReader';
import { resolveBotClaudeAuth } from '../../factory/claudeApiKey';
import { resolveBackgroundLaunch } from '../../account/backgroundLaunchAccount';
import { noticeBot } from '../../factory/botNotices';
import { currentWakeItem, getWakeQueue } from '../../factory/wakeQueue';
import { runningOwnerWords, turnOnOwnerWords } from '../../factory/ownerAsked';
import { getFactLog } from '../../factory/factLog';
import { probeBotExecSupport } from '../../factory/botExecSandbox';
import { isVaultLocked } from '../../factory/vaultLock';
import { getConnectApp, getConnectorSignIns } from '../../connectors/connectApp';
import { resolveClaudeExecutable } from '../../claude/resolveClaudeExecutable';
import { hasHiddenText } from '../../../shared/botTextScan';
import { APP_CARD_IPC, APP_LOOK_STOP_ACT, type AppCardRequest } from '../../../shared/connectApp';
import { readUiLocale, translator } from '../../quit/quitAndStopCopy';

/** The owner reads these words on a card before they answer. */
const HIDDEN_WORDS = 'the words for the owner hold characters that do not show: write them again without them';

export const SECRETS_FILENAME = 'secrets.json';
const URL_MAX = 500;
/** The logins of ownerLogin; an app has a card of its own (appCards.ts). */
type OwnLogin = Exclude<LoginService, 'app'>;
const LOGIN_SERVICES: readonly OwnLogin[] = ['github', 'claude', 'website'];

// The caller rules of room.rpc.ts, restated here so this module registers
// before the rooms module (importing room.rpc.ts would register it first).
type Caller = { kind: 'bot'; bot: BotBinding } | { kind: 'operator' };

function refusal<C extends string>(code: C, message: string): FactoryRefusal<C> {
  return { ok: false, code, message };
}

function factoryCaller(ctx: RpcContext | undefined): Caller | FactoryRefusal<'not_bot'> {
  if (ctx?.bot) return { kind: 'bot', bot: ctx.bot };
  if (ctx?.operator === true) return { kind: 'operator' };
  return refusal('not_bot', 'this call needs a bot identity or the operator');
}

function botHasTool(_bot: BotBinding, tool: BotToolName): boolean {
  return botSurfaceOf().tools.has(tool);
}

function params(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export interface SecretHandlerDeps {
  store: () => SecretStore | null;
  writer: () => RoomWriter | null;
  ports: () => Partial<FactoryRoomPorts>;
  /** Is this key a connection's (default: the running library and store)? */
  isConnectionKey?: (name: string) => boolean;
  /** The guest provenance of the bot's running wake. Default: wakeTaint.ts. */
  guestWake?: (botId: string) => GuestProvenance;
  /** Whether the bot's live conversation holds data from a signed-in task
   *  (none: yes). Default: conversationMarks.ts. */
  signedIn?: (botId: string) => boolean;
  /** The cards for apps. Default: the running ones (appCards.ts). */
  appCards?: () => Pick<AppCards, 'ask'> | null;
  /** The hosts of the bot's own connections (their addresses). Default:
   *  the connection library. */
  connectionHosts?: (botId: string) => readonly string[];
}

function botConnectionHosts(botId: string): string[] {
  try {
    return (getConnectorStore()?.forBot(botId) ?? []).flatMap((c) => {
      try {
        return c.remote?.url ? [new URL(c.remote.url).hostname] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/** A guest-sourced wake (or one of unknown provenance) asks the owner for
 *  no key or sign-in: what it would be used for is not the owner's own
 *  request. */
function guestRefusal(bot: BotBinding, deps: SecretHandlerDeps): FactoryRefusal<'not_now'> | null {
  return (deps.guestWake ?? guestOfRunningWake)(bot.botId) !== false ? refusal('not_now', GUEST_TURN_STARTS_NO_WORKERS) : null;
}

function notStarted(): FactoryRefusal<'not_started'> {
  return refusal('not_started', 'the key store is not running yet');
}

/** The thread, idempotency key and default parent (the owner message the
 *  running wake answers: wakeReplyTo) of a card a bot's call posts. From a
 *  conversation that holds data from a signed-in task the card (the bot's
 *  label and words) goes to the bot's own 1:1, where no other bot reads it:
 *  one aimed at another thread is refused, as a room_post there is. */
function botCardPlace(
  p: Record<string, unknown>,
  ports: Partial<FactoryRoomPorts>,
  bot: BotBinding,
  writer: Pick<RoomWriter, 'get'>,
  deps: Pick<SecretHandlerDeps, 'signedIn'>,
  what: string,
): { threadId: ThreadId; clientPostId?: string; replyTo?: string } | FactoryRefusal<'invalid' | 'not_now'> {
  const named = p.threadId === undefined ? undefined : parseThreadId(p.threadId);
  if (named === null) return refusal('invalid', 'threadId is not a thread id');
  if (namesOthersThread(ports, bot, named)) return refusal('invalid', OTHERS_THREAD_REFUSAL);
  // Another bot's 1:1 with the owner is that bot's: no card of this one there.
  const dmOf = named === undefined ? null : dmThreadBot(named);
  if (dmOf !== null && dmOf !== bot.botId) return refusal('invalid', 'another bot\'s 1:1 with the owner is not a thread you post in');
  if (p.clientRequestId !== undefined && !isClientId(p.clientRequestId)) return refusal('invalid', 'clientRequestId is not a valid key');
  const signedIn = (deps.signedIn ?? conversationSignedIn)(bot.botId) !== false;
  const dm = dmThreadId(bot.botId);
  if (signedIn && named !== undefined && named !== dm) return refusal('not_now', signedInRefusal(`${what} outside your 1:1`, bot.botId));
  const threadId = signedIn ? dm : named ?? runningWakeThread(ports, bot.botId) ?? GENERAL_THREAD;
  const wake = runningWake(ports, bot.botId);
  const clientPostId = (p.clientRequestId as string | undefined) ?? wakeOrdinals.next(wake, 'post');
  const replyTo = wakeReplyTo(writer, wake, bot.workspaceId, threadId);
  return { threadId, ...(clientPostId ? { clientPostId } : {}), ...(replyTo ? { replyTo } : {}) };
}

/** `botSecret.request`: a `secret_request` card in the bot's own room. */
export function handleSecretRequest(raw: unknown, ctx: RpcContext | undefined, deps: SecretHandlerDeps): unknown {
  const caller = factoryCaller(ctx);
  if ('ok' in caller) return caller;
  if (caller.kind !== 'bot') return refusal('bot_only', 'secret_request is a bot\'s');
  const bot = caller.bot;
  if (!botHasTool(bot, 'secret_request')) return refusal('surface', 'this bot has no secret_request');
  const guest = guestRefusal(bot, deps);
  if (guest) return guest;
  const writer = deps.writer();
  const store = deps.store();
  if (!writer || !store) return notStarted();
  const p = params(raw);
  if (!isBotSecretName(p.name)) {
    return refusal('invalid_name', 'name must be an upper-case env name that reads as a credential, e.g. NPM_TOKEN, OPENAI_API_KEY or DEPLOY_SECRET (not WMUX_*)');
  }
  const label = oneLine(p.label, BOT_SECRET_LIMITS.LABEL_MAX);
  if (hasHiddenText(label)) return refusal('invalid', HIDDEN_WORDS);
  if (!label) return refusal('invalid', `label is required (at most ${BOT_SECRET_LIMITS.LABEL_MAX} characters)`);
  if (typeof p.why !== 'string' || !p.why.trim() || p.why.length > BOT_SECRET_LIMITS.WHY_MAX) {
    return refusal('invalid', `why is required (at most ${BOT_SECRET_LIMITS.WHY_MAX} characters)`);
  }
  if (hasHiddenText(p.why)) return refusal('invalid', HIDDEN_WORDS);
  const ports = deps.ports();
  const place = botCardPlace(p, ports, bot, writer, deps, 'ask for a key');
  if ('ok' in place) return place;
  const r = writer.post({
    workspaceId: bot.workspaceId,
    threadId: place.threadId,
    kind: 'secret_request',
    actor: { kind: 'bot', workspaceId: bot.workspaceId, botId: bot.botId },
    title: label,
    body: p.why.trim(),
    refs: { secretName: p.name },
    state: 'open',
    ...(place.replyTo ? { replyTo: place.replyTo } : {}),
    ...(place.clientPostId ? { clientPostId: place.clientPostId } : {}),
  });
  if (!r.ok) return refusal('invalid', r.message);
  const code = store.refusal({ botId: bot.botId, names: [p.name] })?.code;
  return { ok: true, cardId: r.card.id, threadId: r.card.threadId, name: p.name, stored: store.has(p.name), usable: !code, ...(code && code !== 'missing' ? { state: code } : {}), ...(r.duplicate ? { duplicate: true } : {}) };
}

/** `botSecret.list`: names and use, never values. */
export function handleSecretList(_raw: unknown, ctx: RpcContext | undefined, deps: SecretHandlerDeps): unknown {
  const caller = factoryCaller(ctx);
  if ('ok' in caller) return caller;
  if (caller.kind === 'bot' && !botHasTool(caller.bot, 'secret_list')) return refusal('surface', 'this bot has no secret_list');
  const store = deps.store();
  if (!store) return notStarted();
  // A connection's keys are not a bot's to hand out: a bot's list leaves them out.
  const owned = deps.isConnectionKey ?? ((n: string) => isConnectionKey(n));
  const secrets = store.list()
    .filter((e) => caller.kind !== 'bot' || !owned(e.name))
    .map(({ bots, ...e }) => {
      if (caller.kind !== 'bot') return { ...e, ...(bots ? { bots } : {}), usable: store.has(e.name) };
      // Why this bot cannot use one, so it does not ask for a stored key again.
      const refused = store.refusal({ botId: caller.bot.botId, names: [e.name] });
      return { ...e, usable: !refused, ...(refused ? { state: refused.code, why: secretRefusalText(refused) } : {}) };
    });
  return { ok: true, secrets };
}

/** A website login page a card may open: https, no credentials in it. */
export function loginPageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > URL_MAX || /\s/.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return null;
  return u.toString();
}

/** What a login is to, in words: the service's name, a website's host. */
const SERVICE_NAMES: Readonly<Record<Exclude<OwnLogin, 'website'>, string>> = { github: 'GitHub', claude: 'Claude' };

function loginTarget(service: OwnLogin, url: string | null | undefined): string {
  if (service !== 'website') return SERVICE_NAMES[service];
  return url ? new URL(url).hostname : 'the website';
}

function loginTitle(service: OwnLogin, url: string | null): string {
  return `Log in to ${loginTarget(service, url)}`;
}

/** `botLogin.request`: a `login_request` card in the bot's own room. */
export function handleLoginRequest(raw: unknown, ctx: RpcContext | undefined, deps: SecretHandlerDeps): unknown {
  const caller = factoryCaller(ctx);
  if ('ok' in caller) return caller;
  if (caller.kind !== 'bot') return refusal('bot_only', 'login_request is a bot\'s');
  const bot = caller.bot;
  if (!botHasTool(bot, 'login_request')) return refusal('surface', 'this bot has no login_request');
  const guest = guestRefusal(bot, deps);
  if (guest) return guest;
  const writer = deps.writer();
  if (!writer) return notStarted();
  const p = params(raw);
  if (p.service === 'app') return requestApp(bot, p, writer, deps);
  if (!(LOGIN_SERVICES as readonly unknown[]).includes(p.service)) return refusal('invalid', 'service is github, claude, website or app');
  const service = p.service as OwnLogin;
  if (p.app !== undefined) return refusal('invalid', 'app is for service "app" only');
  let url: string | null = null;
  if (service === 'website') {
    url = loginPageUrl(p.url);
    if (!url) return refusal('invalid', `url must be an https login page (at most ${URL_MAX} characters, no user name or password in it)`);
    // The owner's browser opens it: from a conversation that holds data from
    // a signed-in task, or may, only the bare address of a host one of the bot's
    // connections uses (no path, query or fragment, no other host).
    if ((deps.signedIn ?? conversationSignedIn)(bot.botId) !== false || maybeSignedInNoted(bot.botId)) {
      const u = new URL(url);
      const hosts = (deps.connectionHosts ?? botConnectionHosts)(bot.botId);
      if (u.pathname !== '/' || u.search || u.hash || !hosts.includes(u.hostname)) {
        return refusal('not_now', signedInRefusal('ask for a login page other than the bare address of one of your connections\' hosts', bot.botId));
      }
    }
  } else if (p.url !== undefined) {
    return refusal('invalid', 'url is for a website login only');
  }
  if (typeof p.why !== 'string' || !p.why.trim() || p.why.length > BOT_SECRET_LIMITS.WHY_MAX) {
    return refusal('invalid', `why is required (at most ${BOT_SECRET_LIMITS.WHY_MAX} characters)`);
  }
  if (hasHiddenText(p.why)) return refusal('invalid', HIDDEN_WORDS);
  const ports = deps.ports();
  const place = botCardPlace(p, ports, bot, writer, deps, 'ask for a login');
  if ('ok' in place) return place;
  const r = writer.post({
    workspaceId: bot.workspaceId,
    threadId: place.threadId,
    kind: 'login_request',
    actor: { kind: 'bot', workspaceId: bot.workspaceId, botId: bot.botId },
    title: loginTitle(service, url),
    body: p.why.trim(),
    refs: { label: service, ...(url ? { url } : {}) },
    state: 'open',
    ...(place.replyTo ? { replyTo: place.replyTo } : {}),
    ...(place.clientPostId ? { clientPostId: place.clientPostId } : {}),
  });
  if (!r.ok) return refusal('invalid', r.message);
  return { ok: true, cardId: r.card.id, threadId: r.card.threadId, ...(r.duplicate ? { duplicate: true } : {}) };
}

/** `botLogin.request` for an app of wmux's list: a card the owner connects it
 *  from (appCards.ts). */
async function requestApp(bot: BotBinding, p: Record<string, unknown>, writer: RoomWriter, deps: SecretHandlerDeps): Promise<unknown> {
  if (p.url !== undefined) return refusal('invalid', 'an app is named by its id, never by an address');
  if (typeof p.why !== 'string' || !p.why.trim() || p.why.length > BOT_SECRET_LIMITS.WHY_MAX) {
    return refusal('invalid', `why is required (at most ${BOT_SECRET_LIMITS.WHY_MAX} characters)`);
  }
  if (hasHiddenText(p.why)) return refusal('invalid', HIDDEN_WORDS);
  const apps = (deps.appCards ?? getAppCards)();
  if (!apps) return refusal('not_started', 'apps are not running yet');
  const why = p.why.trim();
  // First, whatever comes of it: a retried turn counts its posts the same way.
  const place = botCardPlace(p, deps.ports(), bot, writer, deps, 'ask for an app');
  if ('ok' in place) return place;
  const r = await apps.ask(bot, p.app, (service) => {
    const posted = writer.post({
      workspaceId: bot.workspaceId,
      threadId: place.threadId,
      kind: 'login_request',
      actor: { kind: 'bot', workspaceId: bot.workspaceId, botId: bot.botId },
      title: `Connect ${service.name}`,
      body: why,
      refs: { label: 'app', appId: service.id },
      state: 'open',
      ...(place.replyTo ? { replyTo: place.replyTo } : {}),
      ...(place.clientPostId ? { clientPostId: place.clientPostId } : {}),
    });
    return posted.ok ? { ok: true as const, card: posted.card } : refusal('invalid', posted.message);
  });
  if (!r.ok) return refusal(r.code, r.message);
  if ('open' in r) return { ok: true, cardId: r.open.id, threadId: r.open.threadId, duplicate: true };
  if (!r.written.ok) return r.written;
  return { ok: true, cardId: r.written.card.id, threadId: r.written.card.threadId, next: 'End the turn: you are woken once the owner has answered.' };
}

/** What one question to an app runs on: the sign-in of the bot's turns
 *  (memory.rpc.ts does the same for the tidy-up); null when there is none now. */
async function appReaderBase(botId: string, cwd: string): Promise<AppReaderBase | null> {
  const bot = getBotStore()?.get(botId);
  const auth = resolveBotClaudeAuth();
  if (!bot || auth.mode === 'refused') return null;
  const launch = auth.mode === 'apiKey' ? { kind: 'run' as const, env: {} } : await resolveBackgroundLaunch(bot.workspaceId, 'claude', { resuming: false, conversationAccountId: undefined, checkQuota: true });
  if (launch.kind === 'hold') return null;
  const { botDisallowedTools, claudeTurnEnv, ensureBotApiKeyConfigDir } = await import('../../deck/ClaudeSdkAdapter');
  const exe = resolveClaudeExecutable();
  return {
    env: claudeTurnEnv(process.env, auth, launch.env, auth.mode === 'apiKey' ? ensureBotApiKeyConfigDir(path.dirname(cwd)) : null),
    ...(exe ? { pathToClaudeCodeExecutable: exe } : {}),
    cwd,
    disallowedTools: botDisallowedTools([]),
    ...(bot.engine.kind === 'claude-sdk' && bot.engine.model ? { model: bot.engine.model } : {}),
  };
}

/** `botApp.ask`: the owner's question of this turn, looked up in an app. */
export function handleAppAsk(raw: unknown, ctx: RpcContext | undefined, deps: SecretHandlerDeps & { appAsks?: () => Pick<AppAsks, 'ask'> | null }): unknown {
  const caller = factoryCaller(ctx);
  if ('ok' in caller) return caller;
  if (caller.kind !== 'bot') return refusal('bot_only', 'app_ask is a bot\'s');
  if (!botHasTool(caller.bot, 'app_ask')) return refusal('surface', 'this bot has no app_ask');
  const guest = guestRefusal(caller.bot, deps);
  if (guest) return guest;
  return (deps.appAsks ?? getAppAsks)()?.ask(caller.bot, params(raw).app) ?? notStarted();
}

/** The running wake a bot may ask for an app in: on the owner's words, clean,
 *  and not stopped by them (a stopped turn's wake runs until its engine ends). */
export function appRequestTurn(botId: string): string | null {
  const wake = currentWakeItem(botId);
  if (!wake || getBotRuntime()?.turnStopped(botId)) return null;
  return runningWakeAttended(botId) || (turnOnOwnerWords(botId) && !runningWakeTainted(botId) && !conversationTainted(botId)) ? wake.id : null;
}

export function registerSecretHandlers(router: Pick<FactoryRouter, 'register'>, deps: SecretHandlerDeps): void {
  router.register(BOT_SECRET_RPC.request, async (raw, ctx) => handleSecretRequest(raw, ctx, deps));
  router.register(BOT_SECRET_RPC.list, async (raw, ctx) => handleSecretList(raw, ctx, deps));
  router.register(BOT_SECRET_RPC.loginRequest, async (raw, ctx) => handleLoginRequest(raw, ctx, deps));
  router.register(BOT_SECRET_RPC.appAsk, async (raw, ctx) => handleAppAsk(raw, ctx, deps));
}

// ── The owner's side (main-window IPC) ────────────────────────────────────

export type OwnerSecretResult =
  | { ok: true; entry: BotSecretEntry }
  | { ok: false; code: string; message: string };

export interface OwnerSecretDeps extends SecretHandlerDeps {
  now?: () => number;
  /** The owner deleted a key a bot asked for or last used: one system card
   *  in that bot's conversation. Best effort. */
  noteDeleted?: (botId: string, name: string) => void;
  /** Every bot, on or off: whose open requests a rule change may answer. */
  bots?: () => ReadonlyArray<Pick<BotProfile, 'id' | 'workspaceId'>>;
  /** The tasks whose running workers already hold a key, and stopping them. */
  holders?: () => readonly string[];
  stopHolders?: () => Promise<KeyHoldersStopped>;
}

/** The card a deleted key posts in a bot's conversation thread: its name
 *  only, never its value, worded from its notice code (`secret.deleted`) in
 *  the reader's language. */
export function postSecretDeletedCard(writer: Pick<RoomWriter, 'append'> | null, workspaceId: string, threadId: ThreadId, name: string): boolean {
  if (!writer) return false;
  const card = writer.append({
    workspaceId,
    threadId,
    kind: 'fact',
    actor: { kind: 'system' },
    title: `Key deleted: ${name}`,
    body: 'The owner deleted it from the keys in Settings. Workers already running keep it until they stop, and the bot\'s next wake is told it is gone.',
    notice: { code: 'secret.deleted', args: { name } },
  });
  return !!card;
}

/** An open request card of `kind` in `workspaceId`, or a refusal text. */
function openRequestCard(writer: RoomWriter, workspaceId: unknown, cardId: unknown, kind: 'secret_request' | 'login_request'): RoomCard | string {
  if (!isRoomWorkspaceId(workspaceId) || typeof cardId !== 'string' || !cardId) return 'the request card is not named';
  const card = writer.get(workspaceId, cardId);
  if (!card || card.kind !== kind || card.actor.kind !== 'bot') return 'no such request card';
  if (card.state !== 'open') return 'the request was answered already';
  return card;
}

/** Added to a wake that says a key may be used, while all keys are locked. */
function lockedNote(deps: OwnerSecretDeps): string {
  return deps.store()?.locked ? ' The owner has locked all keys for now: it works once they unlock them, so do not start that worker yet.' : '';
}

/** Close a request card and wake the bot that asked, with the owner's
 *  words (a name and a service, never a value). `done`: the fact card's
 *  title, or the whole system card. False when the card did not close:
 *  nothing is posted and nobody is woken. `overCap`: the wake is queued like
 *  an owner's message, past a full queue. */
function settleRequest(writer: RoomWriter, ports: Partial<FactoryRoomPorts>, card: RoomCard, done: string | Pick<RoomCardInput, 'title' | 'body' | 'notice'>, wakeText: string, overCap?: true): boolean {
  if (!writer.setState(card.workspaceId, card.id, 'resolved')) return false;
  writer.append({
    workspaceId: card.workspaceId, threadId: card.threadId, kind: 'fact',
    ...(typeof done === 'string' ? { actor: { kind: 'human' }, title: done } : { actor: { kind: 'system' }, ...done }),
  });
  if (card.actor.kind !== 'bot') return true;
  try {
    ports.wakes?.enqueue({
      botId: card.actor.botId,
      workspaceId: card.actor.workspaceId,
      reason: { kind: 'human', text: wakeText, source: 'desktop', clientMessageId: `settle:${card.id}` },
      priority: 0,
      ...(overCap ? { overCap } : {}),
      ...(card.threadId !== GENERAL_THREAD ? { threadId: card.threadId } : {}),
    });
  } catch (err) {
    console.warn('[factory] secrets: the asking bot was not woken', err instanceof Error ? err.message : '');
  }
  return true;
}

/** FACTORY secret set: store one value from the modal. The answer never
 *  carries the value. */
export function ownerSetSecret(raw: unknown, deps: OwnerSecretDeps): OwnerSecretResult {
  const store = deps.store();
  if (!store) return { ok: false, code: 'not_started', message: 'The key store is not running yet.' };
  const p = params(raw);
  const writer = deps.writer();
  let card: RoomCard | null = null;
  if (p.cardId !== undefined) {
    if (!writer) return { ok: false, code: 'not_started', message: 'Rooms are not running yet.' };
    const found = openRequestCard(writer, p.workspaceId, p.cardId, 'secret_request');
    if (typeof found === 'string') return { ok: false, code: 'invalid_card', message: found };
    if (found.refs?.secretName !== p.name) return { ok: false, code: 'invalid_card', message: 'the card asks for another name' };
    card = found;
  }
  // A connection's key is replaced in its connection, never from a bot's card.
  if (typeof p.name === 'string' && (deps.isConnectionKey ?? ((n: string) => isConnectionKey(n)))(p.name)) {
    return { ok: false, code: 'connection_key', message: `${p.name} is a connection's key. Replace it in Settings › Bots › Connections.` };
  }
  const r = store.set(p.name, p.value, {
    ...(card ? { label: card.title } : {}),
    ...(card && card.actor.kind === 'bot' ? { requestedBy: card.actor.botId } : {}),
  });
  if (!r.ok) return { ok: false, code: r.code, message: r.message };
  const name = r.entry.name;
  const saved = (w: RoomWriter, of: RoomCard): boolean => settleRequest(
    w,
    deps.ports(),
    of,
    `Key saved: ${name}`,
    `The owner saved the secret ${name} you asked for. A worker you start with fanout_start secret_names ["${name}"] gets it as that env var; you never see the value.${lockedNote(deps)}`,
    true,
  );
  if (card && writer) saved(writer, card);
  // Entered in Settings: it answers the bots that asked for it and may use it.
  if (!card && writer) {
    try {
      settleRequestsNowAllowed(store, writer, name, deps.bots?.() ?? [], (of) => saved(writer, of));
    } catch (err) {
      console.warn('[factory] secrets: requests for a key entered again were not answered', err instanceof Error ? err.message : '');
    }
  }
  return { ok: true, entry: r.entry };
}

/** FACTORY secret decline: the owner does not have the key an open card asks
 *  for, or closes a request for a connection's key (which no card can take,
 *  stored or not). The card and the same bot's other open cards for that
 *  name close, with one fact card and one wake; the store is not touched. */
export function ownerDeclineSecret(raw: unknown, deps: OwnerSecretDeps): { ok: true } | { ok: false; code: string; message: string } {
  const store = deps.store();
  const writer = deps.writer();
  if (!store || !writer) return { ok: false, code: 'not_started', message: 'The key store is not running yet.' };
  const p = params(raw);
  const card = openRequestCard(writer, p.workspaceId, p.cardId, 'secret_request');
  if (typeof card === 'string') return { ok: false, code: 'invalid_card', message: card };
  const name = card.refs?.secretName;
  if (!name || card.actor.kind !== 'bot') return { ok: false, code: 'invalid_card', message: 'the card names no key' };
  const connection = (deps.isConnectionKey ?? ((n: string) => isConnectionKey(n)))(name);
  // Stored or not cannot be told: the bot is not told the owner lacks it.
  const lost = !connection && store.ruleLost(name) ? store.rulesRefusal() : null;
  if (lost) return { ok: false, code: lost.code, message: lost.message };
  const botId = card.actor.botId;
  // Stored, but not for this bot: the owner may leave it so.
  const refused = !connection && notYours(store, name, botId);
  if (!connection && !refused && store.has(name)) return { ok: false, code: 'already_stored', message: `${name} is already stored.` };
  const closed = settleRequest(
    writer,
    deps.ports(),
    card,
    connection ? `Request closed: ${name} is a connection's key` : refused ? { title: `Not allowed to use the key: ${name}`, notice: { code: 'secret.refused', args: { name } } } : {
      title: `Key not available: ${name}`,
      body: 'The owner does not have this key. The bot is to go on without it, and not ask again unless the owner brings it up.',
      notice: { code: 'secret.declined', args: { name } },
    },
    connection
      ? `The owner closed your request for ${name}: it is a connection's key, entered only in Settings › Bots › Connections. Do not ask for it with secret_request.`
      : refused ? `The owner did not let you use the stored key ${name}. Do not ask for it again unless the owner brings it up. Go on without it, or say what cannot be done without it.`
      : `The owner does not have the key ${name} you asked for. Do not ask for it again unless the owner brings it up. Go on without it, or say what cannot be done without it.`,
    true,
  );
  if (!closed) return { ok: false, code: 'not_saved', message: 'The request could not be closed. Try again.' };
  closeOtherRequests(writer, card, botId, name);
  return { ok: true };
}

/** The same bot's other open cards for a name just answered. */
function closeOtherRequests(writer: RoomWriter, card: RoomCard, botId: string, name: string): void {
  const others = writer.ownerCards(card.workspaceId, (c) => c.kind === 'secret_request' && c.state === 'open'
    && c.actor.kind === 'bot' && c.actor.botId === botId && c.refs?.secretName === name).cards;
  for (const c of others) {
    if (!writer.setState(c.workspaceId, c.id, 'resolved')) {
      console.warn('[factory] secrets: another request for an answered key could not be closed');
    }
  }
}

/** The key is stored and only its list of bots keeps it from `botId`. */
function notYours(store: Pick<SecretStore, 'accessRefusal'>, name: string, botId: string): boolean {
  return store.accessRefusal({ botId, names: [name] })?.code === 'not_yours';
}

/** FACTORY secret allow: the bot of an open card may use the stored key it
 *  asks for. Nothing is typed; the card and the same bot's other open cards
 *  for that name close, with one wake. */
export function ownerAllowSecret(raw: unknown, deps: OwnerSecretDeps): { ok: true } | { ok: false; code: string; message: string } {
  const store = deps.store();
  const writer = deps.writer();
  if (!store || !writer) return { ok: false, code: 'not_started', message: 'The key store is not running yet.' };
  const p = params(raw);
  const card = openRequestCard(writer, p.workspaceId, p.cardId, 'secret_request');
  if (typeof card === 'string') return { ok: false, code: 'invalid_card', message: card };
  const name = card.refs?.secretName;
  if (!name || card.actor.kind !== 'bot') return { ok: false, code: 'invalid_card', message: 'the card names no key' };
  const botId = card.actor.botId;
  // Allowed since the card was drawn (its other card, or Settings): it closes.
  if (store.accessRefusal({ botId, names: [name] }) !== null) {
    if (!notYours(store, name, botId)) return { ok: false, code: 'not_stored', message: `${name} cannot be used now. Enter it again.` };
    const bots = store.list().find((e) => e.name === name)?.bots ?? [];
    const r = store.setRule(name, { bots: [...bots, botId] });
    if (!r.ok) return { ok: false, code: r.code, message: r.message };
  }
  if (!settleAllowed(writer, deps, card, name)) return { ok: false, code: 'not_saved', message: 'The bot may use the key now, but the request could not be closed. Try again.' };
  closeOtherRequests(writer, card, botId, name);
  return { ok: true };
}

/** Close a request for a key its bot may use now, and wake the bot. */
function settleAllowed(writer: RoomWriter, deps: OwnerSecretDeps, card: RoomCard, name: string): boolean {
  return settleRequest(
    writer,
    deps.ports(),
    card,
    { title: `Allowed to use the key: ${name}`, notice: { code: 'secret.allowed', args: { name } } },
    `The owner lets you use the stored key ${name} you asked for. A worker you start with fanout_start secret_names ["${name}"] gets it as that env var; you never see the value.${lockedNote(deps)}`,
    true,
  );
}

/** The open requests for `name` of those of these bots that may use it now are
 *  answered (`settle`), one wake a bot. After a rule change: of the bots it had
 *  turned away, as by Allow; a bot that could use the key already asks for a
 *  new value, and its request stays. Best effort: the change is stored, and a
 *  card left open can still be answered. */
function settleRequestsNowAllowed(store: SecretStore, writer: RoomWriter, name: string, waiting: ReturnType<NonNullable<OwnerSecretDeps['bots']>>, settle: (card: RoomCard) => boolean): void {
  for (const bot of waiting) {
    if (store.accessRefusal({ botId: bot.id, names: [name] }) !== null) continue;
    const card = writer.ownerCards(bot.workspaceId, (c) => c.kind === 'secret_request' && c.state === 'open'
      && c.actor.kind === 'bot' && c.actor.botId === bot.id && c.refs?.secretName === name).cards[0];
    if (!card) continue;
    if (settle(card)) closeOtherRequests(writer, card, bot.id, name);
    else console.warn('[factory] secrets: a request for a key now allowed could not be closed');
  }
}

/** FACTORY secret rule: which bots may use a stored key, until when, and
 *  whether the owner is asked before each use. A connection's key takes no
 *  list of bots: its connection says which. */
export function ownerSetSecretRule(raw: unknown, deps: OwnerSecretDeps): OwnerSecretResult {
  const store = deps.store();
  if (!store) return { ok: false, code: 'not_started', message: 'The key store is not running yet.' };
  const p = params(raw);
  if (typeof p.name !== 'string') return { ok: false, code: 'invalid', message: 'name is required' };
  if (p.bots !== undefined && p.bots !== null && !Array.isArray(p.bots)) return { ok: false, code: 'invalid', message: 'bots is a list, or null for every bot' };
  if (p.endsAt !== undefined && p.endsAt !== null && typeof p.endsAt !== 'number') return { ok: false, code: 'invalid', message: 'endsAt is a time, or null for none' };
  if (p.ask !== undefined && typeof p.ask !== 'boolean') return { ok: false, code: 'invalid', message: 'ask is true or false' };
  const name = p.name;
  const connection = (deps.isConnectionKey ?? ((n: string) => isConnectionKey(n)))(name);
  if (Array.isArray(p.bots) && connection) {
    return { ok: false, code: 'connection_key', message: `${p.name} is a connection's key. Choose its bots on the connection.` };
  }
  const waiting = connection ? [] : (deps.bots?.() ?? []).filter((b) => !['missing', undefined].includes(store.accessRefusal({ botId: b.id, names: [name] })?.code));
  const r = store.setRule(p.name, { ...(p.bots !== undefined ? { bots: p.bots as string[] | null } : {}), ...(p.endsAt !== undefined ? { endsAt: p.endsAt as number | null } : {}), ...(p.ask !== undefined ? { ask: p.ask } : {}) });
  if (!r.ok) return { ok: false, code: r.code, message: r.message };
  const writer = deps.writer();
  if (writer) {
    try {
      settleRequestsNowAllowed(store, writer, name, waiting, (card) => settleAllowed(writer, deps, card, name));
    } catch (err) {
      console.warn('[factory] secrets: requests for a key now allowed were not answered', err instanceof Error ? err.message : '');
    }
  }
  return r;
}

export function ownerDeleteSecret(raw: unknown, deps: OwnerSecretDeps): { ok: boolean } {
  const store = deps.store();
  const name = params(raw).name;
  if (!store || typeof name !== 'string') return { ok: false };
  // Read before the delete: the bots that asked for it or used it last.
  const bots = store.botsOf(name);
  if (!store.delete(name)) return { ok: false };
  for (const botId of bots) {
    try {
      deps.noteDeleted?.(botId, name);
    } catch {
      /* the bot's wake still says it is deleted */
    }
  }
  return { ok: true };
}

export interface LoginCheckPorts {
  github: () => Promise<boolean>;
  claude: () => Promise<boolean>;
}

/** FACTORY login: is the owner signed in to the card's service now? When
 *  they are (or, for a website, when the owner says so with `done`), the
 *  card closes and the bot that asked is woken. */
export async function ownerLogin(raw: unknown, deps: OwnerSecretDeps, checks: LoginCheckPorts): Promise<{ ok: true; service: LoginService; signedIn: boolean } | { ok: false; code: string; message: string }> {
  const writer = deps.writer();
  if (!writer) return { ok: false, code: 'not_started', message: 'Rooms are not running yet.' };
  const p = params(raw);
  const card = openRequestCard(writer, p.workspaceId, p.cardId, 'login_request');
  if (typeof card === 'string') return { ok: false, code: 'invalid_card', message: card };
  const service = card.refs?.label as OwnLogin | undefined;
  if (!service || !(LOGIN_SERVICES as readonly string[]).includes(service)) return { ok: false, code: 'invalid_card', message: 'the card names no service' };
  let signedIn = false;
  if (service === 'website') signedIn = p.done === true;
  else {
    try {
      signedIn = await checks[service]();
    } catch {
      signedIn = false;
    }
  }
  if (signedIn) {
    const what = loginTarget(service, card.refs?.url);
    settleRequest(writer, deps.ports(), card, `Logged in: ${what}`, `The owner finished the ${what} login you asked for.`);
  }
  return { ok: true, service, signedIn };
}

function defaultLoginChecks(): LoginCheckPorts {
  return {
    github: async () => {
      const { ghPrService } = await import('../../github/GhPrService');
      return (await ghPrService.gate(os.homedir(), 'github.com', true)).ok;
    },
    claude: async () => {
      const { loadClaudeCredential } = await import('../../claude/claudeCredential');
      return (await loadClaudeCredential()).ok;
    },
  };
}

/** The main-window IPC handlers. Each answers only the main window's
 *  top frame and never throws (nothing reaches the IPC error log). */
export function registerSecretIpc(getWindow: () => BrowserWindow | null, deps: OwnerSecretDeps, checks: LoginCheckPorts = defaultLoginChecks()): () => void {
  const channels = Object.values(BOT_SECRET_IPC);
  for (const c of channels) ipcMain.removeHandler(c);
  const denied = { ok: false, code: 'not_authorized', message: 'only the wmux window may do this' } as const;
  const guard = <R>(fn: (req: unknown) => R | Promise<R>) =>
    async (e: Electron.IpcMainInvokeEvent, req: unknown): Promise<R | typeof denied | { ok: false; code: 'error'; message: string }> => {
      if (!isMainWindowSender(e, getWindow())) return denied;
      try {
        return await fn(req);
      } catch {
        return { ok: false, code: 'error', message: 'The request failed.' };
      }
    };
  ipcMain.handle(BOT_SECRET_IPC.list, guard(() => {
    const store = deps.store();
    if (!store) return { ok: false as const, code: 'not_started', message: 'The key store is not running yet.' };
    const rulesLost = store.rulesRefusal();
    const refusalNow = store.storeRefusal() ?? (rulesLost ? { ...rulesLost, code: 'rules_unreadable' } : null);
    const lib = getConnectorStore()?.list() ?? [];
    return {
      ok: true as const,
      secrets: store.list().map((e) => {
        const connections = lib.filter((c) => c.secrets.some((s) => s.secret === e.name)).map((c) => c.name);
        return { ...e, usable: store.has(e.name), ...(store.looksCut(e.name) ? { cut: true as const } : {}), ...(connections.length > 0 ? { connections } : {}) };
      }),
      ...(refusalNow ? { cannotStore: { code: refusalNow.code, message: refusalNow.message } } : {}),
      ...(store.locked ? { locked: { ...store.locked, holders: (deps.holders?.() ?? []).length } } : {}),
    };
  }));
  ipcMain.handle(BOT_SECRET_IPC.lock, guard((req) => {
    const store = deps.store();
    const { on } = params(req);
    if (!store) return { ok: false as const, code: 'not_started', message: 'The key store is not running yet.' };
    if (typeof on !== 'boolean') return { ok: false as const, code: 'invalid', message: 'on is true or false' };
    return store.lock(on);
  }));
  ipcMain.handle(BOT_SECRET_IPC.stopHolders, guard(async () => (await deps.stopHolders?.()) ?? { ok: false as const, code: 'not_started', message: 'The bots are not running yet.' }));
  ipcMain.handle(BOT_SECRET_IPC.set, guard((req) => ownerSetSecret(req, deps)));
  ipcMain.handle(BOT_SECRET_IPC.state, guard((req) => {
    const store = deps.store();
    const { name, botId } = params(req);
    if (!store || typeof name !== 'string') return { ok: false as const, code: 'invalid', message: 'name is required' };
    return { ok: true as const, stored: store.has(name), ...(typeof botId === 'string' && notYours(store, name, botId) ? { notAllowed: true as const } : {}), connection: (deps.isConnectionKey ?? ((n: string) => isConnectionKey(n)))(name) };
  }));
  ipcMain.handle(BOT_SECRET_IPC.decline, guard((req) => ownerDeclineSecret(req, deps)));
  ipcMain.handle(BOT_SECRET_IPC.allow, guard((req) => ownerAllowSecret(req, deps)));
  ipcMain.handle(BOT_SECRET_IPC.rule, guard((req) => ownerSetSecretRule(req, deps)));
  ipcMain.handle(BOT_SECRET_IPC.delete, guard((req) => ownerDeleteSecret(req, deps)));
  ipcMain.handle(BOT_SECRET_IPC.login, guard((req) => ownerLogin(req, deps, checks)));
  ipcMain.removeHandler(APP_CARD_IPC);
  ipcMain.handle(APP_CARD_IPC, guard(async (req) => (params(req).act === APP_LOOK_STOP_ACT ? { ok: getAppAsks()?.stopLine(params(req).cardId) === true } : await getAppCards()?.answer(params(req) as unknown as AppCardRequest) ?? { ok: false as const, code: 'not_started', message: 'Rooms are not running yet.' })));
  return () => {
    for (const c of channels) ipcMain.removeHandler(c);
    ipcMain.removeHandler(APP_CARD_IPC);
  };
}

/** The deleted-key card, in the thread the owner last woke the bot in (its
 *  1:1 otherwise), as an archived skill's (skill.rpc.ts). Best effort: a
 *  failure is logged. */
function noteDeletedInRoom(botId: string, name: string): void {
  void (async () => {
    const [{ getBotDirectory }, { latestOwnerWakeThread }] = await Promise.all([
      import('../../factory/botStore'),
      import('../../factory/wakeQueue'),
    ]);
    const bot = getBotDirectory()?.get(botId);
    if (!bot) return;
    postSecretDeletedCard(getRoomWriter(), bot.workspaceId, latestOwnerWakeThread(botId) ?? dmThreadId(botId), name);
  })().catch((err) => console.warn(`[factory] key deleted card not posted: ${String(err)}`));
}

// ── Module ─────────────────────────────────────────────────────────────────

export function createSecretModule(
  deps: Pick<FactoryHostDeps, 'wmuxDir' | 'getMainWindow'>,
  crypto: () => SecretCrypto = electronSecretCrypto,
): FactoryModuleHandle {
  let offIpc: (() => void) | null = null;
  let endAsks: (() => void) | null = null;
  const handlerDeps: OwnerSecretDeps = { store: getSecretStore, writer: getRoomWriter, ports: resolveRoomPorts, noteDeleted: noteDeletedInRoom, bots: () => getBotStore()?.list() ?? [], holders: () => keyHolders(), stopHolders: () => stopKeyHolders() };
  return {
    start() {
      if (getSecretStore()) return;
      const uses = new SecretUseLog(path.join(deps.wmuxDir(), 'factory', SECRET_USES_DIRNAME));
      const store = new SecretStore({
        file: path.join(deps.wmuxDir(), 'factory', SECRETS_FILENAME),
        uses,
        crypto: crypto(),
        onChange: () => {
          const win = deps.getMainWindow();
          if (win && !win.isDestroyed()) win.webContents.send(BOT_EVENT, { type: 'secrets-changed' });
          // A question about a key that changed may have no answer any more.
          getKeyAsks()?.sync();
        },
      });
      store.load();
      setSecretStore(store);
      setSecretGrantSource(getSecretStore);
      setSecretUseLog(uses);
      offIpc = registerSecretIpc(deps.getMainWindow, handlerDeps);
      const reader = new AppReader({
        connector: (botId, id) => getConnectorStore()?.forBot(botId).find((c) => c.id === id) ?? null,
        oauth: getConnectorSignIns,
        query: async () => (await import('../../deck/ClaudeSdkAdapter')).loadSdkQueryFn(),
        base: (botId) => appReaderBase(botId, path.join(deps.wmuxDir(), 'factory')),
        leftOutText: async (app) => (await translator(readUiLocale(electronApp.getPath('userData'), electronApp.getLocale())))('botsPage.app.linkLeftOut').replace('{app}', () => app),
      });
      const asks = new AppAsks({
        writer: getRoomWriter,
        reader: () => reader,
        bot: (id) => getBotStore()?.get(id) ?? null,
        connectors: (id) => getConnectorStore()?.forBot(id) ?? [],
        works: (id) => getConnectApp()?.works(id) === true,
        turn: (id) => {
          const wake = currentWakeItem(id);
          return wake && turnOnOwnerWords(id) && !isWakeStoppedByOwner(wake.id) && !getBotRuntime()?.turnStopped(id) ? wake.id : null;
        },
        ownerWords: runningOwnerWords,
        locked: isVaultLocked,
        cost: (id, usd) => { if (getBotStore()?.get(id)) getBotStore()?.mutateUsage(id, (u) => recordCost(u, usd, Date.now())); },
        workspaces: () => (getBotStore()?.list({}) ?? []).map((b) => b.workspaceId),
        since: (id) => getBotRuntime()?.conversationSince(id) ?? 0,
      });
      setAppAsks(asks);
      const offHalt = onBotHalted((id, wakeId) => { if (id === null) asks.stopAll(); else asks.stop(id, wakeId); });
      // The routines that read apps (routine.rpc.ts asks for this one). A bot's
      // stop, park and removal reach them through the routine store.
      const reports = new AppRoutines({
        store: getRoutineStore,
        writer: getRoomWriter,
        // Not before the connections are read: else each would seem taken away.
        reader: () => (getConnectorStore() && getConnectApp() ? reader : null),
        bot: (id) => getBotStore()?.get(id) ?? null,
        connectors: (id) => getConnectorStore()?.forBot(id) ?? [],
        works: (id) => getConnectApp()?.works(id) === true,
        turn: (id, take) => {
          const store = getBotStore();
          const profile = store?.get(id);
          if (!store || !profile) return false;
          if (take) store.mutateUsage(id, (u) => recordTurn(u, Date.now()));
          return take || checkTurn(profile.budget, store.usageOf(id), Date.now()).ok;
        },
        cost: (id, usd) => { if (getBotStore()?.get(id)) getBotStore()?.mutateUsage(id, (u) => recordCost(u, usd, Date.now())); },
      });
      setAppRoutines(reports);
      endAsks = () => { offHalt(); asks.stopAll(); reports.dispose(); reader.dispose(); setAppAsks(null); setAppRoutines(null); };
      setAppCards(new AppCards({
        writer: getRoomWriter,
        apps: getConnectApp,
        bot: (id) => getBotStore()?.get(id) ?? null,
        connectors: (id) => getConnectorStore()?.forBot(id) ?? [],
        turn: appRequestTurn,
        tainted: conversationTainted,
        signedIn: conversationSignedIn,
        ownerCard: (id) => runningWake(resolveRoomPorts(), id)?.ownerCardId,
        locked: isVaultLocked,
        sandbox: () => probeBotExecSupport(resolveClaudeExecutable()),
        notice: (n) => void noticeBot({ factLog: getFactLog, wakes: getWakeQueue }, n),
        runRoutine: (botId, routineId) => getRoutineStore()?.runNow(botId, routineId) ?? { ok: false, message: 'routines are not running' },
      }));
    },
    dispose() {
      offIpc?.();
      offIpc = null;
      endAsks?.();
      endAsks = null;
      getAppCards()?.stop();
      setAppCards(null);
      setSecretGrantSource(null);
      setSecretUseLog(null);
      setSecretStore(null);
    },
  };
}

registerFactoryRpcModule('secrets', (router, deps) => {
  registerSecretHandlers(router, { store: getSecretStore, writer: getRoomWriter, ports: resolveRoomPorts });
  return createSecretModule(deps);
}, { first: true });
