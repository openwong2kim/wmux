// bot.* — the bot runtime (shared/bot.ts BOT_RPC), registered as the
// `bot-runtime` factory module (main/factory/factoryHost.ts).
//
// Who may call what (§13 rules 1-2). Every method refuses a caller that is
// neither the operator (the renderer bridge) nor a bot:
//   - bot.list: the operator, or any bot (the directory a bot reads to know
//     whom to mention or hand work to, in every workspace);
//   - bot.status: the operator, or a bot reading its own status;
//   - bot.setJob: the operator for any bot; a bot for its own job only, and
//     only while it runs a wake on the owner's words (their message, or
//     their answer to its question, untainted). Main
//     posts a `job_changed` card (with the previous job, for Undo);
//   - bot.create / update / remove / wake / park / resume / interrupt: the
//     operator. No bot parks another.
// A refusal is a typed result `{ok:false, code, message}`, never a throw.
// A bot's picture never crosses the pipe: bot.create / bot.update refuse an
// `avatar`, and every profile these methods answer has it left out (it is
// the owner's, set from Settings, and is never part of a bot's context).
// Before the module started (or after a store failed to load) every method
// answers `not_started`.
//
// start() loads the factory settings, bots.json, the wake queue (R8: a turn
// that was running at quit is marked interrupted, never replayed) and
// sessions.json, builds the runtime, wires bot-origin fan-out tasks to the
// wake queue, and publishes the singletons the other factory modules use
// (getBotDirectory, getWakeQueue, getBotRuntime, getFactorySettings).

import { poolReserveHeldForWorkspace } from '../../worktask/fanoutAccountPool';
import path from 'node:path';
import type { RpcContext, RpcMethod } from '../../../shared/rpc';
import { botWebApart, BOT_EVENT, BOT_ID_RE, BOT_IDENTITY_SLOTS, BOT_JOB_MAX, BOT_RPC, type BotProfile, type BotStatus } from '../../../shared/bot';
import type { FactoryRefusal } from '../../../shared/botSurface';
import { parseThreadId, type CardMarks, type ThreadId } from '../../../shared/room';
import { botHalted } from '../../factory/botHalts';
import { registerFactoryRpcModule, type FactoryHostDeps, type FactoryRouter } from '../../factory/factoryHost';
import { getFactLog, type FactLog } from '../../factory/factLog';
import { getSavedFrom, savingFromConversation } from '../../factory/savedFrom';
import { BotStore, botsFilePath, setBotStore } from '../../factory/botStore';
import { GuestWorkspaceStore, crossesGuestBoundary, expectGuestWorkspaces, guestWorkspacesPath, setGuestWorkspaceStore } from '../../factory/guestWorkspaces';
import type { RoutineRun } from '../../../shared/wake';
import { tasksOfRun } from '../../factory/routineRuns';
import { WakeQueue, wakeQueuePath, setWakeQueue } from '../../factory/wakeQueue';
import { FactorySettingsStore, factorySettingsPath, onFactorySettingsChanged, setFactorySettingsStore } from '../../factory/factorySettings';
import { BotRuntime, BotSessionStore, botSessionsPath, setBotRuntime } from '../../factory/BotRuntime';
import { acpEnginesAllowed, createDefaultBotEngineFactory, runnableDefaultEngine, type BotEngineFactory } from '../../factory/botEngines';
import { recordWorkerEnd } from '../../factory/budget';
import { workerStopsConfirmed } from '../../factory/workerRunEnds';
import { botAccountName, botAccountQuota, type ClaudeUsageCache } from '../../factory/botQuota';
import { openBotWorkers } from '../../factory/openBotWorkers';
import { getFanOutGuards } from '../../worktask/fanoutGuards';
import { getAgentSlots, refreshSlotLiveness } from '../../factory/agentSlots';
import { HeldFanouts, heldFanoutWakesChanged, setHeldFanouts, type HeldFanoutPorts } from '../../factory/heldFanouts';
import { BotFanoutReceipts, botFanoutReceiptsPath, setBotFanoutReceipts } from '../../factory/botFanoutReceipts';
import { installBotFanoutWake } from '../../deck/fanoutCallerNotify';
import { isVerifyReport } from '../../factory/verifyPreset';
import { getTaskLedger } from '../../deck/taskLedgerHost';
import { taskIdOfFactId, type WakeTaskFiles, type WakeTaskSummary } from '../../factory/wakePrompt';
import { getTaskFolderPorts, reportFiles, taskFolderKind, type TaskMission } from '../../factory/taskFolderCleanup';
import type { LedgerEntry } from '../../../shared/ledger';
import { ROOM_FILE_LIMITS } from '../../../shared/roomFiles';
import { botRepoFromFolder, greetNewBot, otherBotsRepo, recordWorkspaceRepo, withWorkspaceRepoLock, workspaceBotsRepo } from '../../factory/botCreate';
import { normalizeRepoKey } from '../../../shared/repoKey';
import { sameRepoKey } from '../../../shared/forgeHosts';
import { WorkspaceRepoStore, getWorkspaceRepoStore, setWorkspaceRepoStore, workspaceReposPath } from '../../factory/workspaceRepos';
import { DISMISSED_ANSWER, getHandoffRouter } from '../../factory/handoffRouter';
import { getWakeTaint, guestGateProvenance, type GuestProvenance, type WakeTaint } from '../../factory/wakeTaint';
import { noteFoldersShown, saveConversationNotes, TAINTED_CONVERSATION_SAVES_NOTHING, conversationTainted, noteMarkRefusal, savesHeldBy } from '../../factory/conversationMarks';
import { conversationBotIds } from '../../factory/guestMessage';
import type { Handoff } from '../../../shared/handoff';
import type { WakeItem } from '../../../shared/wake';
import { ROOMS_DIRNAME, getRoomWriter, resolveRoomPorts, runningWake, runningWakeThread, wakeReplyTo } from '../../factory/roomWriter';
import { gateStopRefusal } from '../../factory/gateStop';
import { getFactoryStopPorts, stopFactoryWork, type FactoryStopPorts, type FactoryStopResult } from '../../factory/factoryStop';
import { UNKNOWN_ROOT_REFUSAL } from '../../../shared/rpc';
import { noteBotSetChanged } from '../../phone/BotPromptPushFeed';
import { usageReserveHoldForWorkspace } from '../../usage/usageReserve';
import { agentRow } from '../../../shared/agentIdentity';

type Refusal = FactoryRefusal<'not_authorized' | 'not_started' | 'invalid_argument' | 'not_found' | 'not_running' | 'too_many_bots' | 'dropped' | 'not_owner_words' | 'not_a_repo' | 'repo_untrusted' | 'no_remote' | 'repo_mismatch' | 'stop_failed' | 'not_saved'>;

function refuse(code: Refusal['code'], message: string): Refusal {
  return { ok: false, code, message };
}

const HUMAN_TEXT_MAX = 16 * 1024;
const USAGE_CHANGED_DEBOUNCE_MS = 5_000;

type Caller = { kind: 'operator' } | { kind: 'bot'; botId: string; role: string } | null;

function callerOf(ctx: RpcContext | undefined): Caller {
  if (ctx?.bot) return { kind: 'bot', botId: ctx.bot.botId, role: ctx.bot.role };
  if (ctx?.operator === true) return { kind: 'operator' };
  return null;
}

function botIdParam(params: Record<string, unknown>): string | null {
  const v = params['botId'];
  return typeof v === 'string' && BOT_ID_RE.test(v) ? v : null;
}

/** A status as a caller reads it: a bot does not read the owner's account
 *  and its usage limits, nor the account a signed-out bot is on, nor which
 *  conversation another bot's turn is in. */
export function statusFor(caller: Caller, status: BotStatus | null): BotStatus | null {
  if (!status || caller?.kind !== 'bot') return status;
  const elsewhere = status.currentTurn && status.botId !== caller.botId;
  if (!elsewhere && (!status.quota && !status.ownerMessages && !status.addedMessages && status.lastError?.account === undefined)) return status;
  const out = { ...status };
  delete out.quota;
  delete out.ownerMessages;
  delete out.addedMessages;
  if (elsewhere) out.currentTurn = { startedAt: status.currentTurn!.startedAt };
  if (out.lastError?.account !== undefined) {
    const lastError = { ...out.lastError };
    delete lastError.account;
    out.lastError = lastError;
  }
  return out;
}

/** A profile as the pipe answers it: without the picture and the
 *  owner's connected folders (the window has its own way to them), and for a bot
 *  caller without the Google rules (an account address and what it watches)
 *  who can ask it, its web switch, or its work folder. */
export function pipeProfile(bot: BotProfile, opts: { forBot?: boolean } = {}): BotProfile {
  const out = { ...bot };
  delete out.avatar;
  delete out.connected;
  delete out.keptFromSearch;
  if (opts.forBot) {
    delete out.googleRules;
    delete out.folder;
    delete out.askers;
    delete out.web;
  }
  return out;
}

/** The runtime pieces a handler needs, or null before start. */
interface Live {
  store: BotStore;
  runtime: BotRuntime;
  /** The wake queue (bot.setJob reads the running wake's reason; bot.create
   *  queues a greeting). Absent in tests that do not need it. */
  queue?: WakeQueue;
  /** The saved conversations, written once more at quit. Absent in tests
   *  that do not need them. */
  sessions?: BotSessionStore;
}

/** The ports bot.setJob reads: the running wake of a bot and the room to
 *  post the `job_changed` card in. Overridable for tests. */
export interface SetJobPorts {
  /** The id of the wake the bot is running now, or null. */
  runningWakeId: (botId: string) => string | null;
  /** That wake's thread, or null (the card then lands in `general`). */
  runningThread: (botId: string) => string | null;
  /** The owner card that started that wake (RunningWake.ownerCardId), or
   *  null. Missing: none. */
  ownerCardId?: (botId: string) => string | null;
  /** `replyTo`: the owner card the card answers, kept only when it is a
   *  `human` card of the card's room and thread (wakeReplyTo). */
  post: (card: { workspaceId: string; threadId?: string; actor: { kind: 'bot'; workspaceId: string; botId: string } | { kind: 'human' }; title: string; body?: string; refs: { botId: string; botIds: string[] }; jobChange: { botId: string; previous: string | null; next: string | null }; marks?: CardMarks; replyTo?: string }) => void;
  /** The bot has a job now (set by itself or the owner): its greeting
   *  question closes (handoffRouter.ts closeIntroQuestions). */
  jobGiven?: (botId: string) => void;
  /** The running wake carries the owner's own answer to this bot's
   *  question (wakeOnOwnerAnswer). Missing: no wake does. */
  ownerAnswer?: (botId: string, wake: Pick<WakeItem, 'reason'>) => boolean;
  /** That wake's guest provenance (wakeTaint.ts wakeGuest). Missing: clean. */
  wakeGuest?: (wake: Pick<WakeItem, 'reason' | 'botId' | 'workspaceId'>) => GuestProvenance;
  /** Whether the bot's live conversation took in outside text (none: yes).
   *  Missing: conversationMarks.ts. */
  conversationTainted?: (botId: string) => boolean;
}

/** The wake carries the owner's own answer to the bot's question: an
 *  `answer` handoff from the owner to this bot, replying to a question this
 *  bot asked that is still on record (a pruned question no longer says
 *  which hop it resumed), not a question closed without an answer, and not
 *  one resuming a hop that read outside text (wakeTaint.ts). No taint
 *  tracker reads as tainted. Pure over its deps. */
export function wakeOnOwnerAnswer(
  botId: string,
  wake: Pick<WakeItem, 'reason'>,
  deps: { handoff: (id: string) => Handoff | null; taint: Pick<WakeTaint, 'wakeTainted'> | null },
): boolean {
  try {
    if (wake.reason.kind !== 'handoff') return false;
    const h = deps.handoff(wake.reason.handoffId);
    if (!h || h.kind !== 'answer' || h.from.kind !== 'human' || h.payload.body === DISMISSED_ANSWER) return false;
    if (h.to.kind !== 'bot' || h.to.botId !== botId) return false;
    const ask = h.replyTo ? deps.handoff(h.replyTo) : null;
    if (!ask || ask.kind !== 'ask_person' || ask.from.kind !== 'bot' || ask.from.botId !== botId) return false;
    return !!deps.taint && !deps.taint.wakeTainted(wake);
  } catch {
    return false;
  }
}

const defaultSetJobPorts: SetJobPorts = {
  runningWakeId: (botId) => runningWake(resolveRoomPorts(), botId)?.wakeId ?? null,
  runningThread: (botId) => runningWakeThread(resolveRoomPorts(), botId),
  ownerCardId: (botId) => runningWake(resolveRoomPorts(), botId)?.ownerCardId ?? null,
  wakeGuest: (wake) => getWakeTaint()?.wakeGuest(wake) ?? 'unknown',
  post: ({ replyTo: candidate, ...card }) => {
    const writer = getRoomWriter();
    if (!writer) return;
    const threadId = (card.threadId ?? 'general') as ThreadId;
    const replyTo = wakeReplyTo(writer, candidate ? { ownerCardId: candidate } : null, card.workspaceId, threadId);
    writer.append({ ...card, kind: 'job_changed', threadId }, replyTo ? { replyTo } : undefined);
  },
  jobGiven: (botId) => {
    void getHandoffRouter()?.closeIntroQuestions(botId).catch(() => undefined);
  },
  ownerAnswer: (botId, wake) => wakeOnOwnerAnswer(botId, wake, { handoff: (id) => getHandoffRouter()?.get(id) ?? null, taint: getWakeTaint() }),
};

/** What bot.remove stops the bot's work through. Overridable for tests. */
export interface RemovePorts {
  stopPorts: () => FactoryStopPorts | null;
  /** The bot is gone: its waiting approval requests end and its skills go
   *  (approvals.ts botRemoved, botSkills.ts removeBot). Best effort. */
  afterRemove?: (botId: string) => Promise<void>;
}

/** What else a removed bot leaves behind: its approval requests still
 *  waiting expire (their cards close), its skills and work items are
 *  dropped, and its browser profile is cleared. */
export async function forgetRemovedBot(botId: string): Promise<void> {
  const [{ getApprovalService }, { getBotSkillStore }, { getBotWorkItemStore }, { getBotBrowserClearer }, { getAppCards }] = await Promise.all([
    import('../../factory/approvals'),
    import('../../factory/botSkills'),
    import('../../factory/botWorkItems'),
    import('../../browser-session/botBrowserSession'),
    import('../../factory/appCards'),
  ]);
  try {
    getApprovalService()?.botRemoved(botId);
  } catch (err) {
    console.warn(`[factory] bot.remove: ${botId}'s approval requests not closed: ${String(err)}`);
  }
  try {
    getAppCards()?.botRemoved(botId);
  } catch (err) {
    console.warn(`[factory] bot.remove: what it connects not stopped: ${String(err)}`);
  }
  try {
    getBotSkillStore()?.removeBot(botId);
  } catch (err) {
    console.warn(`[factory] bot.remove: ${botId}'s skills not removed: ${String(err)}`);
  }
  try {
    await getBotWorkItemStore()?.remove(botId);
  } catch (err) {
    console.warn(`[factory] bot.remove: ${botId}'s work items not removed: ${String(err)}`);
  }
  try {
    await getBotBrowserClearer()?.(botId);
  } catch (err) {
    console.warn(`[factory] bot.remove: ${botId}'s browser data not cleared: ${String(err)}`);
  }
}

/** In a wake not known clean, a bot lists only the bots of the conversation
 *  that wake is in. */
function defaultListScope(botId: string): ReadonlySet<string> | undefined {
  if (guestGateProvenance(botId) === false) return undefined;
  return conversationBotIds(resolveRoomPorts(), botId);
}

/** The bot.* handlers over a live-runtime getter. Exported for tests. */
export function registerBotRpcHandlers(
  router: FactoryRouter,
  live: () => Live | null,
  setJobPorts: SetJobPorts = defaultSetJobPorts,
  removePorts: RemovePorts = { stopPorts: getFactoryStopPorts, afterRemove: forgetRemovedBot },
  /** The bots a bot may list now: undefined for all (a clean wake), else
   *  those of its running wake's conversation (guestMessage.ts). */
  listScope: (botId: string) => ReadonlySet<string> | undefined = defaultListScope,
): void {
  const NOT_STARTED = refuse('not_started', 'the bot runtime is not running');

  router.register(BOT_RPC.list, async (params, ctx?: RpcContext) => {
    const caller = callerOf(ctx);
    if (!caller) return refuse('not_authorized', 'bot.list is for the operator and the bots');
    const l = live();
    if (!l) return NOT_STARTED;
    const workspaceId = typeof params['workspaceId'] === 'string' ? params['workspaceId'] : undefined;
    const scope = caller.kind === 'bot' ? listScope(caller.botId) : undefined;
    // A bot lists only its side of a guest workspace's boundary: inside one,
    // its own workspace's bots; elsewhere, none of a guest workspace's.
    const ownWs = caller.kind === 'bot' ? l.store.get(caller.botId)?.workspaceId ?? ctx?.bot?.workspaceId ?? null : null;
    const bots = l.store.list(workspaceId ? { workspaceId } : {}).filter((b) => (!scope || scope.has(b.id))
      && (caller.kind !== 'bot' || (ownWs !== null && !crossesGuestBoundary(ownWs, b.workspaceId))));
    if (caller.kind === 'bot') {
      // Their jobs may be from folders the owner connected.
      for (const b of bots) {
        const from = b.job ? getSavedFrom().of(b.id, [b.job]) : null;
        if (from) noteFoldersShown(caller.botId, from);
      }
      try {
        await saveConversationNotes(caller.botId);
      } catch {
        return refuse('not_started', 'wmux could not save that this conversation reads the bots\' jobs; try again');
      }
    }
    return {
      ok: true,
      bots: bots.map((bot) => ({ bot: pipeProfile(bot, { forBot: caller.kind === 'bot' }), status: statusFor(caller, l.runtime.status(bot.id)) })),
    };
  });

  router.register(BOT_RPC.status, async (params, ctx?: RpcContext) => {
    const caller = callerOf(ctx);
    if (!caller) return refuse('not_authorized', 'bot.status is for the operator and the bot itself');
    const requested = params['botId'] === undefined && caller.kind === 'bot' ? caller.botId : botIdParam(params);
    if (!requested) return refuse('invalid_argument', 'botId must be a bot id');
    if (caller.kind === 'bot' && requested !== caller.botId) {
      return refuse('not_authorized', 'a bot may read only its own status');
    }
    const l = live();
    if (!l) return NOT_STARTED;
    const status = statusFor(caller, l.runtime.status(requested));
    return status ? { ok: true, status } : refuse('not_found', `no bot ${requested}`);
  });

  router.register(BOT_RPC.setJob, async (params, ctx?: RpcContext) => {
    const caller = callerOf(ctx);
    if (!caller) return refuse('not_authorized', 'bot.setJob is for the operator and the bot itself');
    const p = params ?? {};
    let botId: string | null;
    if (caller.kind === 'bot') {
      if (p['botId'] !== undefined && p['botId'] !== caller.botId) return refuse('not_authorized', 'a bot sets only its own job');
      botId = caller.botId;
    } else {
      botId = botIdParam(p);
      if (!botId) return refuse('invalid_argument', 'botId must be a bot id');
    }
    const job = p['job'];
    if (job !== null && typeof job !== 'string') return refuse('invalid_argument', 'job must be text or null');
    const l = live();
    if (!l) return NOT_STARTED;
    if (caller.kind === 'bot') {
      // Only the owner assigns a job: the bot writes it during a wake on the
      // owner's own words (their message, or their answer to its question —
      // the greeting asks for the job), never on a fact, another bot's
      // handoff or a schedule.
      const wakeId = setJobPorts.runningWakeId(botId);
      const wake = wakeId ? l.queue?.get(wakeId) ?? null : null;
      // A job runs in every later wake: never one from a guest-sourced wake
      // (or one whose provenance is unknown).
      const ownerWords = !!wake && wake.botId === botId && wake.state === 'running'
        && (wake.reason.kind === 'human' || setJobPorts.ownerAnswer?.(botId, wake) === true)
        && (setJobPorts.wakeGuest?.(wake) ?? false) === false;
      if (!ownerWords) {
        return refuse('not_owner_words', 'a bot sets its job only while it answers the owner\'s own message, or their answer to its question');
      }
      // Nor from a conversation that took in outside text, or may hold
      // something from a signed-in app: the owner's words in it do not make
      // what it read clean.
      const held = savesHeldBy(botId, setJobPorts.conversationTainted ?? conversationTainted);
      if (held) {
        noteMarkRefusal(botId, held);
        return refuse('not_authorized', TAINTED_CONVERSATION_SAVES_NOTHING);
      }
    }
    // A job is in every later session: where its words come from goes first.
    const old = l.store.get(botId)?.job;
    if (typeof job === 'string') {
      const made = old ? [old] : [];
      if (!(caller.kind === 'bot' ? savingFromConversation(botId, job, made) : getSavedFrom().saving(botId, job, null, made))) return refuse('not_started', 'wmux could not save where these words come from, so the job was not set; try again');
    }
    const r = l.store.setJob(botId, job);
    if (!r.ok) return refuse(r.code, r.code === 'invalid_argument' ? `job must be 1-${BOT_JOB_MAX} characters, no control characters but newlines` : r.message);
    const next = r.bot.job ?? null;
    // The card shows the job as it was as well.
    const jobFrom = getSavedFrom().of(botId, [r.previous, next].filter((x): x is string => !!x));
    if (next !== null) setJobPorts.jobGiven?.(botId);
    if (next !== r.previous) {
      l.runtime.profileChanged(botId);
      const thread = caller.kind === 'bot' ? setJobPorts.runningThread(botId) : null;
      const ownerCardId = caller.kind === 'bot' ? setJobPorts.ownerCardId?.(botId) ?? null : null;
      setJobPorts.post({
        workspaceId: r.bot.workspaceId,
        ...(thread ? { threadId: thread } : {}),
        actor: caller.kind === 'bot' ? { kind: 'bot', workspaceId: r.bot.workspaceId, botId } : { kind: 'human' },
        title: `${r.bot.name}'s job ${next === null ? 'was cleared' : 'changed'}`,
        ...(next !== null ? { body: next } : {}),
        refs: { botId, botIds: [botId] },
        jobChange: { botId, previous: r.previous, next },
        ...(caller.kind !== 'bot' && jobFrom ? { marks: { botId, conversation: `job:${botId}`, connectedRead: jobFrom } } : {}),
        ...(ownerCardId ? { replyTo: ownerCardId } : {}),
      });
    }
    return { ok: true, bot: pipeProfile(r.bot, { forBot: caller.kind === 'bot' }), previous: r.previous, ...(next === r.previous ? { unchanged: true } : {}) };
  });

  // A bot's ACP engine (Hermes, or any ACP command) is picked by the owner in
  // its profile (FACTORY_BOT_SET_ENGINE, main window only): over the pipe,
  // bot.create and bot.update neither set nor change one. A test build on
  // isolated data (acpEnginesAllowed) keeps the pipe route for its smoke.
  const acpEngineRefusal = (engine: unknown, current?: BotProfile): ReturnType<typeof refuse> | null => {
    if (acpEnginesAllowed()) return null;
    const wantsAcp = !!engine && typeof engine === 'object' && (engine as { kind?: unknown }).kind === 'acp';
    if (!wantsAcp && current?.engine.kind !== 'acp') return null;
    return refuse('not_authorized', 'a bot\'s ACP engine (Hermes) is picked in the bot\'s profile in wmux, not over the pipe');
  };

  const operatorOnly = (
    method: RpcMethod,
    run: (l: Live, params: Record<string, unknown>) => unknown | Promise<unknown>,
  ): void => {
    router.register(method, async (params, ctx?: RpcContext) => {
      if (callerOf(ctx)?.kind !== 'operator') return refuse('not_authorized', `${method} is for the operator only`);
      const l = live();
      if (!l) return NOT_STARTED;
      return run(l, params ?? {});
    });
  };

  operatorOnly(BOT_RPC.park, (l, params) => {
    const botId = botIdParam(params);
    if (!botId) return refuse('invalid_argument', 'botId must be a bot id');
    return l.runtime.park(botId);
  });

  operatorOnly(BOT_RPC.create, (l, params) => {
    if (params['avatar'] !== undefined) return refuse('invalid_argument', 'a bot\'s picture is set in Settings, not through bot.create');
    if (params['greet'] !== undefined && typeof params['greet'] !== 'boolean') return refuse('invalid_argument', 'greet must be a boolean');
    const acpRefused = params['engine'] !== undefined ? acpEngineRefusal(params['engine']) : null;
    if (acpRefused) return acpRefused;
    const r = l.store.create({
      workspaceId: params['workspaceId'],
      template: params['template'],
      role: params['role'],
      name: params['name'],
      job: params['job'],
      engine: params['engine'],
      workerAgent: params['workerAgent'],
      triggers: params['triggers'],
      budget: params['budget'],
      repo: params['repo'],
      enabled: params['enabled'],
    });
    if (!r.ok) return refuse(r.code, r.message);
    // `greet: true`: the bot's first wake greets the owner (Add bot does this
    // always; a scripted create opts in).
    const queue = l.queue;
    if (params['greet'] === true && greetNewBot(r.bot, queue ? (input) => queue.enqueue(input) : null)) l.runtime.kick();
    return { ok: true, bot: pipeProfile(r.bot), status: l.runtime.status(r.bot.id) };
  });

  operatorOnly(BOT_RPC.update, async (l, params) => {
    const botId = botIdParam(params);
    if (!botId) return refuse('invalid_argument', 'botId must be a bot id');
    const raw = params['patch'];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return refuse('invalid_argument', 'patch must be an object');
    let patch = raw as Record<string, unknown>;
    if ('engine' in patch) {
      const acpRefused = acpEngineRefusal(patch.engine, l.store.get(botId) ?? undefined);
      if (acpRefused) return acpRefused;
    }
    // A repository set here, from a picked folder or as a `repo` itself, is
    // the workspace's: checked against its other bots' (a workspace works on
    // one), saved, remembered and given to its bots without one, all under
    // the workspace's lock (botCreate.ts withWorkspaceRepoLock).
    const setsRepo = 'repoFolder' in patch || (!!patch.repo && typeof patch.repo === 'object');
    const apply = async (): Promise<unknown> => {
      if ('repoFolder' in patch) {
        // A picked folder becomes the repo as "Add bot" resolves it.
        const { repoFolder, ...rest } = patch;
        if ('repo' in rest) return refuse('invalid_argument', 'send repo or repoFolder, not both');
        const resolved = await botRepoFromFolder(l.store, botId, repoFolder);
        if (!resolved.ok) return refuse(resolved.code, resolved.message);
        patch = { ...rest, repo: resolved.repo };
      } else if (setsRepo) {
        const key = normalizeRepoKey((patch.repo as { repoKey?: unknown }).repoKey);
        const current = otherBotsRepo(l.store, botId);
        if (key && current && !sameRepoKey(current.repoKey, key)) {
          return refuse('repo_mismatch', `This workspace's other bots work on ${current.repoKey} (${current.repoPath}); the repository given is ${key}. A workspace works on one repository.`);
        }
      }
      // A repository a bot of the workspace already held is not newly chosen:
      // the bots without one were left so by the owner and stay so.
      const heldBefore = workspaceBotsRepo(l.store, l.store.get(botId)?.workspaceId) !== null;
      // From now on a Hermes bot's web use is marked (webApart.ts): what its
      // conversation read before is not known, so that is marked first.
      const cur = l.store.get(botId);
      if (patch.web === true && cur && cur.web !== true && botWebApart({ engine: cur.engine, web: true })) {
        try {
          await l.runtime.markOwnConversation(botId);
        } catch (err) {
          console.warn(`[factory] ${botId}: its conversation could not be marked: ${String(err)}`);
          return refuse('not_saved', 'wmux could not save this bot\'s conversation, so nothing changed; try again');
        }
      }
      // The owner's correction of a job keeps where its words come from.
      if (typeof patch.job === 'string' && cur?.job && patch.job !== cur.job && !getSavedFrom().saving(botId, patch.job, null, [cur.job])) {
        return refuse('not_saved', 'wmux could not save where the words of the job come from, so nothing changed; try again');
      }
      const r = l.store.update(botId, patch);
      if (!r.ok) return refuse(r.code, r.message);
      l.runtime.profileChanged(botId);
      if (setsRepo && r.bot.repo) recordWorkspaceRepo(l.store, r.bot.workspaceId, r.bot.repo, { profileChanged: (id) => l.runtime.profileChanged(id) }, { fill: !heldBefore });
      if ('job' in patch && r.bot.job) setJobPorts.jobGiven?.(botId);
      return { ok: true, bot: pipeProfile(r.bot), status: l.runtime.status(botId) };
    };
    return setsRepo ? withWorkspaceRepoLock(l.store.get(botId)?.workspaceId, apply) : apply();
  });

  // Removing a bot stops its work first, as Stop does for one bot
  // (factoryStop.ts): its turn is interrupted, its open tasks end "stopped
  // by owner", its workers and gates are stopped — then the profile goes
  // (its routines with it, routine.rpc.ts) and a tombstone keeps its name for the cards it wrote. `hue`: its colour slot.
  // The bot is switched off before the stop takes its snapshot, so no turn
  // (and no worker) starts while the stop waits. A stop that could
  // not stop everything keeps the bot, off, and says so: deleting again
  // retries. Its routines are quiet by the off switch alone, so a kept bot
  // turned on again gets them back.
  operatorOnly(BOT_RPC.remove, async (l, params) => {
    const botId = botIdParam(params);
    if (!botId) return refuse('invalid_argument', 'botId must be a bot id');
    const rawHue = params['hue'];
    if (rawHue !== undefined && !(Number.isInteger(rawHue) && (rawHue as number) >= 0 && (rawHue as number) < BOT_IDENTITY_SLOTS)) {
      return refuse('invalid_argument', `hue must be an integer 0-${BOT_IDENTITY_SLOTS - 1}`);
    }
    if (!l.store.get(botId)) return refuse('not_found', `no bot ${botId}`);
    // Off first (its queue goes, no new turn starts; a running turn is
    // still there for the stop to mark and interrupt), then the stop.
    if (l.store.get(botId)?.enabled) {
      l.store.update(botId, { enabled: false });
      l.runtime.profileChanged(botId);
    }
    const ports = removePorts.stopPorts();
    let stopping: Promise<FactoryStopResult> | null = null;
    if (ports) stopping = stopFactoryWork(ports, { botId, keepRoutines: true });
    else console.warn(`[factory] bot.remove: the factory stop is not running; ${botId}'s workers were not stopped`);
    let stopped: FactoryStopResult | null = null;
    if (stopping) {
      try {
        stopped = await stopping;
      } catch (err) {
        return refuse('stop_failed', `Some of the bot's work could not be stopped (${String(err)}); it is off now. Delete it again to retry.`);
      }
      if (!stopped.ok) {
        // #2388: a pane left running says why (a delete again is refused the same way).
        return refuse('stop_failed', stopped.message?.includes(UNKNOWN_ROOT_REFUSAL)
          ? `${stopped.message} The bot is off now.`
          : 'Some of the bot\'s work could not be stopped; it is off now. Delete it again to retry.');
      }
    }
    if (!l.runtime.remove(botId, rawHue !== undefined ? { hue: rawHue as number } : {})) return refuse('not_found', `no bot ${botId}`);
    await removePorts.afterRemove?.(botId).catch((err) => console.warn(`[factory] bot.remove: ${botId} not fully forgotten: ${String(err)}`));
    return {
      ok: true,
      botId,
      ...(stopped ? { stopped: { ok: stopped.ok, workersStopped: stopped.workersStopped, tasksCancelled: stopped.tasksCancelled } } : {}),
    };
  });

  operatorOnly(BOT_RPC.wake, (l, params) => {
    const botId = botIdParam(params);
    if (!botId) return refuse('invalid_argument', 'botId must be a bot id');
    if (!l.store.get(botId)) return refuse('not_found', `no bot ${botId}`);
    const text = params['text'];
    if (text !== undefined && (typeof text !== 'string' || text.trim().length === 0 || text.length > HUMAN_TEXT_MAX)) {
      return refuse('invalid_argument', `text must be 1-${HUMAN_TEXT_MAX} characters`);
    }
    const source = params['source'] === 'phone' ? 'phone' : 'desktop';
    const clientMessageId = typeof params['clientMessageId'] === 'string' ? params['clientMessageId'] : undefined;
    const threadId = params['threadId'] === undefined ? undefined : parseThreadId(params['threadId']);
    if (threadId === null) return refuse('invalid_argument', 'threadId must be a room thread id');
    const item = l.runtime.wake(botId, {
      ...(typeof text === 'string' ? { text } : {}),
      source,
      ...(clientMessageId ? { clientMessageId } : {}),
      ...(threadId ? { threadId } : {}),
    });
    if (!item) return refuse('dropped', 'the wake was not queued (bot disabled, or its queue is full)');
    l.runtime.kick();
    return { ok: true, wake: item };
  });

  operatorOnly(BOT_RPC.resume, (l, params) => {
    const botId = botIdParam(params);
    if (!botId) return refuse('invalid_argument', 'botId must be a bot id');
    const parkedAt = params['parkedAt'];
    if (parkedAt !== undefined && !Number.isSafeInteger(parkedAt)) return refuse('invalid_argument', 'parkedAt must be a time in ms');
    return l.runtime.resume(botId, parkedAt as number | undefined);
  });

  operatorOnly(BOT_RPC.interrupt, (l, params) => {
    const botId = botIdParam(params);
    if (!botId) return refuse('invalid_argument', 'botId must be a bot id');
    const wakeId = params['wakeId'];
    if (wakeId !== undefined && typeof wakeId !== 'string') return refuse('invalid_argument', 'wakeId must be the id of a turn\'s wake');
    // The owner's Stop, not wmux's own (BotRuntime.ts pump).
    botHalted(botId, wakeId);
    return l.runtime.interrupt(botId, wakeId);
  });

  operatorOnly(BOT_RPC.addNow, (l, params) => {
    const botId = botIdParam(params);
    if (!botId) return refuse('invalid_argument', 'botId must be a bot id');
    const wakeId = params['wakeId'];
    if (typeof wakeId !== 'string') return refuse('invalid_argument', 'wakeId must be the id of a turn\'s wake');
    return l.runtime.addNow(botId, wakeId);
  });
}

/** The routine run a task fact's task was started in, or null (exported for
 *  tests). */
export function runOfTaskFact(factId: string): RoutineRun | null {
  // The owner's answer about words to a worker of a run goes back into the run.
  const decided = (): string | undefined => {
    const f = (getFactLog() as FactLog | null)?.readWhere?.(0, (x) => x.id === factId, 1).facts[0];
    return f?.payload?.topic === 'approval.decided' ? f.ref?.taskId : undefined;
  };
  const taskId = taskIdOfFactId(factId) ?? decided();
  return (taskId && getTaskLedger().get(taskId)?.dispatch?.routineRun) || null;
}

/** A task's ledger row as a wake reports it (exported for tests). */
export function taskSummaries(taskIds: readonly string[]): WakeTaskSummary[] {
  const ledger = getTaskLedger();
  const out: WakeTaskSummary[] = [];
  for (const id of taskIds) {
    const e = ledger.get(id);
    if (!e) continue;
    const stopped = gateStopRefusal(e);
    out.push({
      taskId: e.id,
      title: e.title,
      status: e.status,
      ...(e.summary ? { summary: e.summary } : {}),
      ...(e.gate
        ? {
            gate: {
              exitCode: e.gate.exitCode,
              ...(e.gate.headSha ? { headSha: e.gate.headSha } : {}),
              ...(e.gate.skipped ? { skipped: e.gate.skipped } : {}),
            },
          }
        : {}),
      ...(stopped ? { stopped } : {}),
    });
  }
  return out;
}

/**
 * The files of the woken bot's done tasks it has not settled yet, by task
 * id, for its wake (exported for tests). Only a `task.done` fact counts, of
 * a task the bot started whose row still reads done (review_requested or
 * completed) and was last written by its worker or the system, not by the
 * bot settling it. The files are read from the task's own folder, as its
 * mission names it (reportFiles). `forOwner`: for the owner's own card
 * (webApart.ts): whatever fact tells of the task and whoever settled it, and
 * every file.
 */
export async function wakeTaskFiles(
  botId: string,
  factIds: readonly string[],
  folders: ReturnType<typeof getTaskFolderPorts> = getTaskFolderPorts(),
  forOwner = false,
): Promise<Map<string, WakeTaskFiles>> {
  const out = new Map<string, WakeTaskFiles>();
  if (!folders) return out;
  const ledger = getTaskLedger();
  const rows: LedgerEntry[] = [];
  for (const id of factIds) {
    const taskId = forOwner || id.startsWith('task.done:') ? taskIdOfFactId(id) : null;
    const row = taskId ? ledger.get(taskId) : undefined;
    if (!row || row.dispatch?.origin.kind !== 'bot' || row.dispatch.origin.botId !== botId) continue;
    if ((row.status !== 'review_requested' && row.status !== 'completed') || (!forOwner && row.updatedBy?.kind === 'brain')) continue;
    if (!rows.includes(row)) rows.push(row);
  }
  const byOwner = new Map<string, Map<string, TaskMission> | null>();
  for (const row of rows) {
    if (!byOwner.has(row.ownerWorkspaceId)) byOwner.set(row.ownerWorkspaceId, await folders.missions(row.ownerWorkspaceId).catch(() => null));
    const mission = byOwner.get(row.ownerWorkspaceId)?.get(row.id);
    if (!mission || mission.detached === true || !taskFolderKind(mission.folder, mission.branch, botId, folders.roots)) continue;
    const { files, leftOut } = reportFiles(row, mission.folder, forOwner ? Infinity : ROOM_FILE_LIMITS.PER_CARD);
    if (files.length === 0) continue;
    out.set(row.id, { files, ...(leftOut > 0 ? { filesLeftOut: leftOut } : {}), ...(row.dispatch?.threadId ? { threadId: row.dispatch.threadId } : {}) });
  }
  return out;
}

export interface BotRuntimeModuleOptions {
  engines?: BotEngineFactory;
}

/** The module body (exported for tests). */
export function botRuntimeModule(router: FactoryRouter, deps: FactoryHostDeps, opts: BotRuntimeModuleOptions = {}) {
  let live: Live | null = null;
  let offWake: (() => void) | null = null;
  let offStore: (() => void) | null = null;
  let offSettings: (() => void) | null = null;
  let offUsage: (() => void) | null = null;
  let usageTimer: ReturnType<typeof setTimeout> | null = null;
  registerBotRpcHandlers(router, () => live);

  const send = (payload: unknown): void => {
    const win = deps.getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(BOT_EVENT, payload);
  };

  return {
    start: () => {
      const wmuxDir = deps.wmuxDir();
      const settings = new FactorySettingsStore(factorySettingsPath(wmuxDir));
      settings.load();
      // The guest workspaces first: the bot store's load checks its bots
      // against them, and every check reads 'unknown' until they are set.
      expectGuestWorkspaces();
      const guestWorkspaces = new GuestWorkspaceStore({ file: guestWorkspacesPath(wmuxDir), roomsDir: path.join(wmuxDir, 'factory', ROOMS_DIRNAME) });
      guestWorkspaces.load();
      setGuestWorkspaceStore(guestWorkspaces);
      const store = new BotStore(botsFilePath(wmuxDir), { defaultEngine: () => runnableDefaultEngine(settings.get().defaultEngine) });
      store.load();
      const workspaceRepos = new WorkspaceRepoStore({ file: workspaceReposPath(wmuxDir) });
      workspaceRepos.load();
      setWorkspaceRepoStore(workspaceRepos);
      const sessions = new BotSessionStore(botSessionsPath(wmuxDir));
      sessions.load();
      const receipts = new BotFanoutReceipts(botFanoutReceiptsPath(wmuxDir));
      receipts.load();
      let runtime: BotRuntime | null = null;
      let usage: ClaudeUsageCache | null = null;
      try {
        usage = deps.claudeUsage?.() ?? null;
      } catch (err) {
        console.warn(`[factory] bot quota readings are not wired: ${String(err)}`);
      }
      const queue = new WakeQueue(wakeQueuePath(wmuxDir), {
        isBotEnabled: (botId) => store.get(botId)?.enabled === true,
        botWorkspace: (botId) => store.get(botId)?.workspaceId ?? null,
        runOfFact: runOfTaskFact,
        // A held fan-out's wake that ends, unbooked, hands its slot back.
        onChange: () => {
          runtime?.kick();
          heldFanoutWakesChanged();
        },
      });
      queue.load();
      // Issue wakes queued for a triage bot under its old default triggers
      // never run: those triggers did not check the author.
      for (const botId of store.migratedTriageBots()) queue.dropUnfilteredIssueWakes(botId);
      // PR-event wakes queued under triggers a bot no longer has never run
      // (a reviewer moved to on-request verification). Checked on every
      // start, so a start that failed after the move still gets it done.
      for (const bot of store.list()) queue.dropPrEventWakes(bot.id, new Set(bot.triggers.map((t) => t.kind)));
      // Fan-outs refused only for a worker slot, woken when one frees.
      const heldPorts: HeldFanoutPorts = {
        budget: (botId) => {
          const bot = store.get(botId);
          return bot?.enabled ? bot.budget : null;
        },
        openWorkers: openBotWorkers,
        refreshLiveness: refreshSlotLiveness,
        wakes: () => queue,
        liveWakes: () => queue.list({ states: ['queued', 'running'] }),
        liveLimit: () => getFanOutGuards().liveTaskCap(),
        // Only a bot whose workers spend usage the reserve covers waits for it.
        // With the fan-out account pool on, its workers run on the pool's
        // accounts: held while the reserve holds every one of them.
        reserveHeld: ({ botId, workspaceId }) => agentRow(store.get(botId)?.workerAgent?.agent ?? 'claude')?.usageReserve === true
          && (poolReserveHeldForWorkspace(workspaceId) ?? usageReserveHoldForWorkspace(workspaceId) !== null),
      };
      let held: HeldFanouts;
      try {
        held = HeldFanouts.at(wmuxDir, heldPorts);
        held.load();
      } catch (err) {
        console.warn(`[factory] held fan-outs are kept in memory only: ${String(err)}`);
        held = new HeldFanouts(heldPorts);
      }
      setHeldFanouts(held);
      runtime = new BotRuntime({
        store,
        queue,
        sessions,
        settings: () => settings.get(),
        engines: opts.engines ?? createDefaultBotEngineFactory(),
        wmuxDir,
        resolveTasks: taskSummaries,
        runTasks: tasksOfRun,
        runOfFact: runOfTaskFact,
        resolveTaskFiles: (botId, factIds, forOwner) => wakeTaskFiles(botId, factIds, undefined, forOwner),
        onStatus: (status: BotStatus) => send({ type: 'bot.status', status }),
        workerLoad: (botId) => {
          const open = openBotWorkers(botId);
          const slots = getAgentSlots();
          return {
            running: open.bot,
            factoryRunning: open.factory,
            waiting: slots ? slots.waiting().filter((w) => w.botId === botId).length : 0,
            slots: slots ? { inUse: slots.inUse(), cap: slots.limit() } : null,
          };
        },
        ...(usage ? { claudeQuota: (workspaceId: string, accountId: string | null | undefined) => botAccountQuota(usage, workspaceId, accountId) } : {}),
        claudeAccountName: botAccountName,
      });
      // The bots first: the settings' listeners look them up (routine.rpc.ts).
      setBotStore(store);
      setFactorySettingsStore(settings);
      noteBotSetChanged();
      setWakeQueue(queue);
      setBotRuntime(runtime);
      setBotFanoutReceipts(receipts);
      offStore = store.onChange(() => {
        // A bot disabled or removed drops what it had held: turning it on
        // again starts from its queue, as its wakes do.
        for (const botId of new Set(held.list().map((h) => h.botId))) {
          if (!store.get(botId)?.enabled) held.dropFor(botId);
        }
        send({ type: 'bots-changed' });
        // The phone's copy of what bots are waiting on lists enabled bots only.
        noteBotSetChanged();
      });
      // Every settings write reschedules: switching the factory off, from any
      // caller, cancels the running turns at once. The window is told too:
      // its Bots gate (ROOM_STATUS) is re-read on the push, so a switch
      // written by any caller shows on the rail without a focus change.
      offSettings = onFactorySettingsChanged(() => {
        runtime?.kick();
        send({ type: 'settings-changed' });
      });
      // A new usage reading moves the bots' quota lines: tell the window, at
      // most once per few seconds (live statusline samples come in bursts).
      offUsage = usage?.onChange(() => {
        if (usageTimer) return;
        usageTimer = setTimeout(() => {
          usageTimer = null;
          send({ type: 'bots-changed' });
        }, USAGE_CHANGED_DEBOUNCE_MS);
      }) ?? null;
      try {
        offWake = installBotFanoutWake({
          enqueue: (input) => queue.enqueue(input),
          // A usage change alone sends no event: tell the window, so the
          // profile's running workers and worker time move on. The run
          // itself ends once its worker stopped (workerRunEnds.ts); only
          // while nothing tells that does the row's end end it.
          onWorkerEnded: (botId, taskId) => {
            if (!workerStopsConfirmed()) {
              store.mutateUsage(botId, (u) => {
                recordWorkerEnd(u, taskId, Date.now());
              });
            }
            send({ type: 'bots-changed', botId });
          },
          // A verify task's report wakes its verifier once, from the verify
          // gate (verifyPreset.ts) after the gate at the head is recorded.
          wokenElsewhere: (t) => isVerifyReport(t.entry, t.to),
        });
      } catch (err) {
        console.warn(`[factory] bot fan-out wakes are not wired: ${String(err)}`);
      }
      live = { store, runtime, queue, sessions };
      // A window that listed the bots before start read an empty list, and a
      // store whose bots are all off sends no status: tell it to read again.
      send({ type: 'bots-changed' });
      runtime.kick();
    },
    // Quit: the bots stop first, whatever the other modules still wait on.
    stop: () => {
      live?.runtime.dispose();
    },
    dispose: async () => {
      offWake?.();
      offStore?.();
      offSettings?.();
      offUsage?.();
      if (usageTimer) clearTimeout(usageTimer);
      usageTimer = null;
      const l = live;
      live = null;
      l?.runtime.dispose();
      setBotRuntime(null);
      setBotFanoutReceipts(null);
      setHeldFanouts(null);
      setWakeQueue(null);
      setBotStore(null);
      const workspaceRepos = getWorkspaceRepoStore();
      setWorkspaceRepoStore(null);
      setGuestWorkspaceStore(null);
      setFactorySettingsStore(null);
      await l?.store.flush().catch(() => undefined);
      // Again if a save failed before: the conversations' marks with it.
      await l?.sessions?.flush().catch(() => undefined);
      await workspaceRepos?.flush().catch(() => undefined);
    },
  };
}

registerFactoryRpcModule('bot-runtime', (router, deps) => botRuntimeModule(router, deps));
