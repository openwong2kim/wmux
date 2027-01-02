import { getBotWorkflowStore } from './botWorkflow';
// ─── Factory wiring — the real instances behind every module's ports ───────
//
// Each factory module takes its collaborators as ports, so it builds and
// tests alone. This module points those ports at the running instances, in
// its register function (before any module starts; every resolver reads the
// singletons lazily, so a module that starts later still sees them):
//
//   trigger engine  ← fact log (through the trigger cursor below), wake queue,
//                     bot directory, trust (settings' trusted authors and the
//                     gh login of the owner), factory on/off, gh reads;
//   rooms/handoffs  ← fact log, wake queue, bot directory, the bot runtime's
//                     hooks, the running wake (its thread, id and attempt);
//   bot runtime     ← fact and handoff lookups for wake prompts, the room
//                     thread tail;
//   fact log        ← the bot runtime's hooks (budget refusals, parked bots);
//   phone           ← `moa.wake` with mode 'factory' → the HQ bot;
//   morning report  ← the morning schedule (morningSchedule.ts), on start;
//   worker counts   ← verify tasks whose bot verdict is recorded
//                     (verdictedTasks.ts), on start; the verdict also
//                     closes its verify task in the ledger.
//   task gate       ← the system gate on every other bot task's report
//                     (taskGate.ts), on start;
//   task views      ← each bot's tasks with their stage for the Bots page
//                     (botTasks.ts), and a BOT_EVENT push when a bot task
//                     or a pull request moves;
//   stop            ← the owner's stop of running bot work (factoryStop.ts);
//   worker life     ← the report nudge, the reclaim and resume of an ended
//                     task's worker, the agent budget (workerLifecycleHost.ts).
//
// Bot-owned fan-out tasks wake their bot through installBotFanoutWake (one
// wake per ledger transition, pinned to the task's thread, independent of
// the bot's triggers). No task.* fact is handed to the trigger engine: a bot
// task's would wake its bot twice, and a task no bot started (the owner's GUI
// or pane fan-out) is the owner's to watch, so its facts wake no bot (they
// still land in the log and the rooms). A bot the owner wants on such a task
// is addressed directly (a mention: humanMessage.ts).
//
// The trigger cursor: the last fact seq the trigger engine was handed,
// persisted in `factory/trigger-cursor.json`. On start the facts appended
// after it — while the app was down, or before a crash — are routed first,
// then live ones. The wake queue drops a fact id a bot already holds, so a
// fact routed twice around a crash wakes nobody twice. A first start (no
// cursor) begins at the newest fact: history wakes nobody.

import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { atomicReadJSONSync, atomicWriteJSONSync } from '../../daemon/util/atomicWrite';
import type { BotProfile } from '../../shared/bot';
import type { Fact, FactDraft } from '../../shared/facts';
import type { MoaWakeAttachment, MoaWakePayload, MoaWakeRefusalCode, MoaWakeResult } from '../../shared/moaWake';
import { photoPlaceholderTitle, type RoomAttachment } from '../../shared/roomAttachments';
import type { BotGroup } from '../../shared/botGroup';
import type { RoomCard, ThreadId } from '../../shared/room';
import { wakeAskedAt, type WakeItem, type WakeReason } from '../../shared/wake';
import type { FactorySettings } from '../../shared/factorySettings';
import { GENERAL_THREAD, ROOM_LIMITS, dmThreadBot, dmThreadId, inAnotherBotsDm, isGuestSourcedCard, parseThreadId, taskThreadOf } from '../../shared/room';
import { registerFactoryRpcModule, type FactoryHostDeps, type FactoryModuleHandle } from './factoryHost';
import { getFactLog, type FactLog } from './factLog';
import { noticeBot } from './botNotices';
import { ownHermesRoomClean } from './myHermesTurn';
import { currentWakeItem, currentWakeThread, getWakeQueue } from './wakeQueue';
import { enabledBotsIncludingGuest, getBotDirectory, getBotStore } from './botStore';
import { endRunsOfEndedRows, setWorkerStopsConfirmed } from './workerRunEnds';
import { getFactorySettings } from './factorySettings';
import { onBotHook, type BotHookEvent } from './botHooks';
import { normalizeRepoKey } from './repoWatch';
import { setFactoryTriggerPorts, type BotDirectoryApi, type FactLogApi, type FactoryTrustApi } from './triggerEngine';
import { ROOM_ATTACHMENTS_DIRNAME, RoomAttachmentStore, cardImages, getRoomAttachmentStore, setRoomAttachmentStore } from './roomAttachments';
import { ROOM_FILES_DIRNAME, RoomFileStore, getRoomFileStore, setRoomFileStore } from './roomFiles';
import { noteWebApart, postApartResults, webApart } from './webApart';
import { setSavedTextFolders, setSignedInStaysOut } from './conversationMarks';
import { foldersAtStart, foldersOfJob, foldersOfRoutine } from './rememberedTexts';
import { getSavedFrom } from './savedFrom';
import { botResearchRoot } from './botFolderPath';
import type { LedgerTransition } from '../../daemon/ledger/TaskLedger';
import { cancelledReportDraft } from './factIngest';
import { capBody, getRoomWriter, oneLine, setFactoryRoomPorts, writeFactCards, type FactoryRoomPorts, type RoomBotHookEvent, type RoomWriter, type RunningWake } from './roomWriter';
import { getBotRuntime, setBotRuntimePorts } from './BotRuntime';
import { placeSources } from './botWeb';
import { addNowOf, ownerCardProof, ownerWordsOf } from './ownerAsked';
import { startedBefore } from './earlierRuns';
import { offerFreshRun } from './freshRun';
import { getHandoffRouter, summarizeHandoff } from './handoffRouter';
import { liftGateStop, onGateStopChanged, stopOnSameFailure } from './gateStop';
import { taskIdOfFactId } from './wakePrompt';
import { getApprovalService } from './approvals';
import { wakeContext, type WakeContextPorts } from './wakeContext';
import { readUiLocale } from '../quit/quitAndStopCopy';
import { setFactoryPhoneMessageHandler } from './phoneMessage';
import { postGuestMessage, setGuestPostHandler } from './guestMessage';
import { humanCardIdOfRun, postHumanMessage } from './humanMessage';
import { phoneBot } from './phoneBot';
import { redactStoredSecrets } from './secretRedaction';
import { splitRepoKey } from '../github/GhIssueService';
import { isGitlabRepoKey } from '../github/hostLane';
import { MORNING_SCHEDULE_FILENAME, MORNING_SCHEDULE_ID, MorningSchedule, reportDay } from './morningSchedule';
import { fireMorningReport } from './morningReport';
import { VERDICTED_TASKS_FILENAME, VerdictedTasks, installVerifyTaskClose, setVerdictedTasks } from './verdictedTasks';
import { getTaskLedger } from '../deck/taskLedgerHost';
import { onPrVerdictRecorded } from '../github/prVerdictStore';
import { BOT_EVENT } from '../../shared/bot';
import { isRemoteTask, type LedgerEntry } from '../../shared/ledger';
import { git } from '../git/git';
import { getSharedTaskGateRunner } from '../worktask/TaskGateRunner';
import { TREE_DESTROY_TIMEOUT_MS, destroyedTreeOf, isPidAlive, sessionsStartedIn, stopSessionsInDir } from '../worktask/stopSessionsInDir';
import { getWorkspaceMirror } from '../workspace/WorkspaceMirror';
import { originDefaultRef, taskFolderFromMissions, taskMissionFromMissions, worktreeFromMissions } from './verifyPreset';
import { setTaskApplyPorts } from './taskApply';
import { completeCheckedTask, completeMergedTask, completeResearchTask, gateCardNoted, installTaskGate, recordNoChangesGate, worktreeHeadMerged } from './taskGate';
import { liveNoChangesCheck } from './noChangesCheck';
import { TaskBranchCache, setBotTaskSources } from './botTasks';
import { WORKSPACES_LOADING, installLateStopSweep, setFactoryStopPorts, type FactoryStopPorts } from './factoryStop';
import { getRoutineStore } from './routines';
import { fileWatchReady } from './fileWatch';
import { pageWatchReady } from './pageWatch';
import { noteRoutineStopped, routineStopped } from './routineRuns';
import { getGroupStore } from './groupStore';
import { getAgentSlots } from './agentSlots';
import { getWorkerResumePorts, isTaskOwnWorkerPane, isWslWorkerPane, reclaimedWorkerState, stopResumedWorker, stopResumedWorkers, workerWorkspaceOf, type WorkerSessionInfo, type WorkerSessionRecordOf } from './workerReclaim';
import { botWorkerSessionRecord } from '../agents/botWorkerMergeGuard';
import { getTaskFolderPorts } from './taskFolderCleanup';
import { getWakeTaint } from './wakeTaint';

// ── Trigger cursor ─────────────────────────────────────────────────────────

export const TRIGGER_CURSOR_FILENAME = 'trigger-cursor.json';
const CURSOR_FLUSH_MS = 1_000;

/** The last fact seq the trigger engine was handed, on disk. */
export class TriggerCursor {
  private seq: number | null = null;
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly file: string, private readonly flushMs: number = CURSOR_FLUSH_MS) {}

  /** The saved seq, or null when none was saved (or the file is unreadable). */
  load(): number | null {
    try {
      const raw = fs.existsSync(this.file) ? atomicReadJSONSync<{ version?: unknown; seq?: unknown }>(this.file) : null;
      const seq = raw?.version === 1 ? raw.seq : undefined;
      this.seq = typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
    } catch {
      this.seq = null;
    }
    return this.seq;
  }

  /** Set the cursor (even backwards: a cursor ahead of the log) and write it now. */
  reset(seq: number): void {
    this.seq = seq;
    this.dirty = true;
    this.flush();
  }

  mark(seq: number): void {
    if (this.seq !== null && seq <= this.seq) return;
    this.seq = seq;
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.flushMs);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty || this.seq === null) return;
    this.dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      atomicWriteJSONSync(this.file, { version: 1, seq: this.seq });
    } catch (err) {
      this.dirty = true;
      console.warn(`[factory] trigger cursor not written: ${String(err)}`);
    }
  }
}

/** A task fact of a task a bot started: its wake comes from the fan-out path. */
export function isBotOwnedTaskFact(f: Fact): boolean {
  return f.kind.startsWith('task.') && typeof f.ref?.botId === 'string' && f.ref.botId.length > 0;
}

/** The line of a reported task that its bot cancelled (cancelledReportDraft),
 *  into the room alone. Best effort: never throws. */
export function writeCancelledReport(writer: RoomWriter | null, t: LedgerTransition, bots?: BotDirectoryApi): void {
  const draft = writer && cancelledReportDraft(t);
  if (!draft) return;
  try {
    writeFactCards(writer, { ...draft, id: `local-task.cancelled:${t.entry.id}@${t.entry.rev}`, seq: 0, dedupeKey: '' }, bots, undefined, () => t.entry);
  } catch (err) {
    console.warn(`[factory] cancelled task ${t.entry.id} has no line: ${String(err)}`);
  }
}

/** A task's lifecycle fact (task.done / task.failed / task.input_required),
 *  whoever started the task. Kept from the trigger engine (see the header):
 *  otherwise every bot of the workspace with a task.* trigger (each lead)
 *  wakes for every task of the owner's own fan-out. */
export function isTaskLifecycleFact(f: Fact): boolean {
  return f.kind.startsWith('task.');
}

/**
 * The fact log as the trigger engine sees it: `subscribe` first replays the
 * facts after the cursor (or none on a first start), then delivers live
 * facts; every delivered seq moves the cursor; facts `accept` refuses are
 * skipped (and still move it).
 */
export function routedFactLog(
  log: FactLogApi & { latestSeq?: () => number },
  cursor: Pick<TriggerCursor, 'load' | 'mark'> & Partial<Pick<TriggerCursor, 'reset'>>,
  accept: (f: Fact) => boolean = (f) => !isTaskLifecycleFact(f),
): FactLogApi {
  return {
    append: (draft) => log.append(draft),
    ...(typeof log.appendResult === 'function' ? { appendResult: (draft: FactDraft) => log.appendResult!(draft) } : {}),
    readSince: (c, filter, limit) => log.readSince(c, filter, limit),
    subscribe(fn) {
      const newest = typeof log.latestSeq === 'function' ? log.latestSeq() : null;
      let saved = cursor.load();
      // No cursor (first start) or one ahead of the log (another data dir):
      // begin at the newest fact.
      if (saved === null || (newest !== null && saved > newest)) {
        saved = newest;
        // Kept now, so facts appended before the next start are routed then
        // even if no fact arrives in this run.
        if (newest !== null) cursor.reset?.(newest);
      }
      let last = saved ?? 0;
      const deliver = (f: Fact): void => {
        if (f.seq <= last) return;
        last = f.seq;
        try {
          if (accept(f)) fn(f);
        } finally {
          cursor.mark(f.seq);
        }
      };
      if (saved !== null) {
        let at: string | null = String(saved);
        for (let i = 0; i < 10_000; i++) {
          const page: { facts: Fact[]; cursor: string | null } = log.readSince(at);
          for (const f of page.facts) deliver(f);
          if (page.cursor === null || page.cursor === at) break;
          at = page.cursor;
        }
      }
      return log.subscribe(deliver);
    },
  };
}

// ── Trust ──────────────────────────────────────────────────────────────────

const OWNER_LOGIN_REFRESH_MS = 10 * 60_000;

/** The host and a working directory for `gh` from the bots' repos
 *  (github.com and the home dir when no bot names one). A GitLab repo is
 *  skipped: its login is not a GitHub one (gitlabLoginTargets). */
export function ownerLoginTarget(bots: readonly Pick<BotProfile, 'repo'>[]): { host: string; cwd: string } {
  for (const b of bots) {
    const key = normalizeRepoKey(b.repo?.repoKey);
    const parts = key && !isGitlabRepoKey(key) ? splitRepoKey(key) : null;
    if (parts && b.repo?.repoPath) return { host: parts.host, cwd: b.repo.repoPath };
  }
  return { host: 'github.com', cwd: os.homedir() };
}

/** Each GitLab host of the bots' repos, with a working directory for glab
 *  (the first bot's repo on it). */
export function gitlabLoginTargets(bots: readonly Pick<BotProfile, 'repo'>[]): Array<{ host: string; cwd: string }> {
  const out = new Map<string, string>();
  for (const b of bots) {
    const key = normalizeRepoKey(b.repo?.repoKey);
    if (!key || !isGitlabRepoKey(key) || !b.repo?.repoPath) continue;
    const host = key.split('/')[0];
    if (!out.has(host)) out.set(host, b.repo.repoPath);
  }
  return [...out].map(([host, cwd]) => ({ host, cwd }));
}

/** Refresh the owner's glab login on each GitLab host: a definite sign-out
 *  forgets the host's login, any other failure keeps the last one read. */
export async function refreshGitlabLogins(
  targets: ReadonlyArray<{ host: string; cwd: string }>,
  logins: Map<string, string>,
  read: (host: string, cwd: string) => Promise<{ login: string } | { signedOut: true } | null>,
): Promise<void> {
  for (const { host, cwd } of targets) {
    const r = await read(host, cwd).catch(() => null);
    if (r && 'login' in r) logins.set(host, r.login);
    else if (r) logins.delete(host);
  }
}

/** Who counts as a trusted author: the settings' logins, plus the owner's gh
 *  login (glab's on a GitLab host) unless the Verifier is off for the
 *  owner's own PRs. */
export function factoryTrust(settings: () => FactorySettings, ownerLogin: () => string | null, ownerLoginOn: (host: string) => string | null = () => null): FactoryTrustApi {
  return {
    trustedAuthors: () => settings().trustedAuthors,
    ownerLogin: () => (settings().verifierOnOwnerPrs === false ? null : ownerLogin()),
    ownerLoginOn: (host) => (settings().verifierOnOwnerPrs === false ? null : ownerLoginOn(host)),
    // Who can ask a bot always counts the owner, whatever the Verifier setting.
    ownLogin: () => ownerLogin(),
    ownLoginOn: (host) => ownerLoginOn(host),
  };
}

// ── Bot hooks → facts ──────────────────────────────────────────────────────

/** A runtime hook as a fact, or null (an interrupted wake is a room card
 *  only). The bot is the actor, so its own refusal never wakes it. */
export function factFromBotHook(ev: BotHookEvent): FactDraft | null {
  const base = { at: ev.at, workspaceId: ev.workspaceId, ref: { botId: ev.botId }, actor: { kind: 'bot' as const, id: ev.botId } };
  if (ev.type === 'bot.budget_exhausted') {
    return { kind: 'bot.budget_exhausted', ...base, payload: { reason: ev.reason, ...(ev.wakeId ? { wakeId: ev.wakeId } : {}), ...(ev.until !== undefined ? { until: ev.until } : {}), ...(ev.parkedAt !== undefined ? { parkedAt: ev.parkedAt } : {}) } };
  }
  if (ev.type === 'bot.workers_full') {
    return { kind: 'bot.workers_full', ...base, payload: { scope: ev.scope, running: ev.running, limit: ev.limit, held: ev.held } };
  }
  if (ev.type === 'bot.error') {
    return { kind: 'bot.error', ...base, payload: { message: ev.message.slice(0, 500), ...(ev.wakeId ? { wakeId: ev.wakeId } : {}), ...(ev.until !== undefined ? { until: ev.until } : {}), ...(ev.code ? { code: ev.code } : {}) } };
  }
  return null;
}

/**
 * The bot runtime's hooks for the rooms module. Turns interrupted at the
 * last quit are reported while the runtime loads its queue, before the
 * rooms module subscribes: they are held (bounded) and replayed to the first
 * subscriber.
 */
export function bufferedBotHooks(subscribe: typeof onBotHook, max = 100): { subscribe(fn: (ev: RoomBotHookEvent) => void): () => void; dispose(): void } {
  let held: BotHookEvent[] | null = [];
  const off = subscribe((ev) => {
    if (!held || ev.type !== 'wake.interrupted') return;
    held.push(ev);
    if (held.length > max) held.shift();
  });
  return {
    subscribe(fn) {
      const replay = held ?? [];
      held = null;
      off();
      for (const ev of replay) {
        try {
          fn(ev);
        } catch {
          /* a listener never breaks the replay */
        }
      }
      return subscribe(fn);
    },
    dispose() {
      held = null;
      off();
    },
  };
}

// ── Bot runtime lookups ────────────────────────────────────────────────────

/** Facts by id from the log (the in-memory window). */
export function resolveFactsFrom(log: unknown, ids: readonly string[]): Fact[] {
  if (ids.length === 0) return [];
  const want = new Set(ids);
  return resolveFactsWhere(log, (f) => want.has(f.id), want.size);
}

/** Facts that match, from the log's in-memory window ([] when unreadable). */
export function resolveFactsWhere(log: unknown, match: (f: Fact) => boolean, limit = 1): Fact[] {
  if (!log || typeof (log as Partial<FactLog>).readWhere !== 'function') return [];
  try {
    return (log as FactLog).readWhere(0, match, limit).facts;
  } catch {
    return [];
  }
}

/** The room cards a wake's context reads, as bot `dmReader` sees them:
 *  another bot's 1:1 cards are left out. */
export function wakeRoomCards(writer: RoomWriter | null, workspaceId: string, threadId: ThreadId | null, limit: number, sinceSeq: number | undefined, dmReader: string): RoomCard[] {
  return writer?.read(workspaceId, { ...(threadId ? { threadId } : {}), limit, ...(sinceSeq !== undefined ? { sinceSeq } : {}), dmReader, turnThread: threadId }).cards ?? [];
}

/** The newest `n` cards of a thread, oldest first, and whether older ones exist. */
export function threadTail(writer: RoomWriter | null, workspaceId: string, threadId: ThreadId, n: number, opts: { guests?: boolean; dmReader?: string } = {}): { cards: RoomCard[]; truncated: boolean; hiddenGuestCards: number } | null {
  if (!writer) return null;
  // An external guest's cards only for the guest's own wake (RoomWriter.read).
  const guests = opts.guests === true;
  // Another bot's 1:1 with the owner is that bot's: a wake run in it (a
  // dispatch said there) reads none of its cards.
  const dmOf = opts.dmReader === undefined ? null : dmThreadBot(threadId);
  if (dmOf !== null && dmOf !== opts.dmReader) return { cards: [], truncated: false, hiddenGuestCards: 0 };
  // Of a group chat the bot is not in it reads what called it and its own
  // cards (RoomWriter.read); work it is woken in it reads.
  const as = opts.dmReader === undefined ? {} : { dmReader: opts.dmReader, turnThread: threadId };
  const page = writer.read(workspaceId, { threadId, limit: n, guests, ...as });
  // Older cards exist when the page is full and one came before it (guest
  // cards left out count as none: the summary's count includes them).
  const first = page.cards[0];
  const truncated = page.cards.length >= n && !!first
    && writer.find(workspaceId, (c) => c.threadId === threadId && c.seq < first.seq, { guests, ...as }) !== null;
  // The guest cards a clean wake leaves out of that window, counted so its
  // prompt can say they exist (their words stay out).
  let hiddenGuestCards = 0;
  if (!guests) {
    let sinceSeq = truncated ? first.seq - 1 : 0;
    for (;;) {
      const more = writer.read(workspaceId, { threadId, sinceSeq, guests: true, ...as });
      hiddenGuestCards += more.cards.filter(isGuestSourcedCard).length;
      if (!more.hasMore || more.nextSinceSeq <= sinceSeq) break;
      sinceSeq = more.nextSinceSeq;
    }
  }
  return { cards: page.cards, truncated, hiddenGuestCards };
}

/** The handoff a task wake answers: the one every task of the wake was
 *  started for (LedgerDispatch.handoffId), or null when the wake names no
 *  task, a task's row is not readable, or its tasks were started for
 *  different handoffs (or none). Pure over `row`. */
export function taskWakeHandoff(reason: WakeItem['reason'], row: (taskId: string) => Pick<LedgerEntry, 'dispatch'> | null): string | null {
  if (reason.kind !== 'facts') return null;
  const taskIds = new Set(reason.factIds.map(taskIdOfFactId).filter((t): t is string => t !== null));
  let found: string | null = null;
  for (const taskId of taskIds) {
    let id: string | undefined;
    try {
      id = row(taskId)?.dispatch?.handoffId;
    } catch {
      return null;
    }
    if (!id || (found !== null && found !== id)) return null;
    found = id;
  }
  return found;
}

/** RunningWake.taskIds: those its facts' ids name, and those a fact of the log
 *  names (a worker's report on a task that had ended). */
function wakeTasks(r: WakeReason, named: ReadonlySet<string>): { taskIds?: string[] } {
  if (r.kind !== 'facts') return {};
  const told = resolveFactsFrom(getFactLog(), r.factIds.filter((id) => taskIdOfFactId(id) === null)).flatMap((f) => (f.ref?.taskId ? [f.ref.taskId] : []));
  const taskIds = [...new Set([...named, ...told])];
  return taskIds.length > 0 ? { taskIds } : {};
}

/** The running wake of a bot, as the rooms and handoffs read it: its id, its
 *  attempt (1-based, the same for the whole turn), the handoff it carries (a
 *  handoff or a mention, or the one its tasks were started for) and an owner
 *  message's run. */
export function runningWakeOf(botId: string): RunningWake | null {
  const item = currentWakeItem(botId);
  if (!item) return null;
  const r = item.reason;
  const taskIds = new Set(r.kind === 'facts' ? r.factIds.map(taskIdOfFactId).filter((t): t is string => t !== null) : []);
  const ownerCardId = r.kind === 'human' ? humanCardIdOfRun(r.runId) : null;
  const taskHandoff = taskWakeHandoff(r, (id) => getTaskLedger().get(id));
  const since = getBotRuntime()?.currentTurn(botId)?.startedAt;
  // Only words the owner wrote on a card of theirs: main queues `human` wakes of
  // its own too (a settled key request, a plan's answer).
  const message = ownerCardProof(getBotRuntime()?.currentMessage(botId) ?? null, getRoomWriter());
  return {
    wakeId: item.id,
    attempt: Math.max(1, item.attempts),
    // A held fan-out's wake leads back to the handoff its asking wake delivered.
    ...(r.kind === 'handoff' || r.kind === 'mention' || (r.kind === 'held_fanout' && r.handoffId) ? { handoffId: r.handoffId } : taskHandoff ? { handoffId: taskHandoff } : {}),
    ...(r.kind === 'human' && r.runId ? { runId: r.runId } : {}),
    reasonKind: r.kind,
    askedAt: wakeAskedAt(item),
    ...(taskIds.size === 1 ? { taskId: [...taskIds][0] } : {}),
    ...wakeTasks(r, taskIds),
    ...(ownerCardId ? { ownerCardId } : {}),
    ...(r.kind === 'human' && r.fresh ? { sentAgainAt: item.enqueuedAt } : {}),
    ...(since !== undefined && message ? { readBack: { wakeId: message.wakeId, threadId: message.threadId, since } } : {}),
  };
}

/** The photos of the owner card a `human` wake answers: its run names the
 *  card (humanRunId), in the bot's own room. */
export function wakeImagesOf(
  writer: Pick<RoomWriter, 'get'> | null,
  store: RoomAttachmentStore | null,
  profile: Pick<BotProfile, 'workspaceId'>,
  item: Pick<WakeItem, 'reason' | 'workspaceId'>,
): { images: Array<{ mediaType: string; data: string }>; missing: number } | null {
  if (item.reason.kind !== 'human') return null;
  const cardId = humanCardIdOfRun(item.reason.runId);
  if (!cardId || !writer) return null;
  const card = writer.get(item.workspaceId || profile.workspaceId, cardId);
  if (!card || card.kind !== 'human' || !card.attachments?.length) return null;
  return cardImages(store, card.workspaceId, card.attachments);
}

// ── Phone ──────────────────────────────────────────────────────────────────

export interface FactoryPhoneDeps {
  settings: () => FactorySettings;
  writer: () => RoomWriter | null;
  ports: () => Partial<FactoryRoomPorts>;
  /** The room's photo store (roomAttachments.ts). Default: the factory's. */
  attachments?: () => RoomAttachmentStore | null;
}

/**
 * A phone message with the factory on: a `human` card and a priority-0 wake,
 * idempotent per (caller, message id). Without a target it is for the phone
 * bot, in that bot's 1:1; with `workspaceId` + `threadId` it is for that one
 * conversation of the Bots page, as the desktop composer posts it: a bot's
 * 1:1 (`dm:<botId>`, that bot alone) or a group chat's thread (every enabled
 * member). A target that names no live bot or group, or one whose bots are
 * all off, is refused before anything is written. Null when the factory is
 * off (the daemon then takes the Moa path, or refuses a targeted message).
 *
 * Photos (`attachments`, targeted only): a first post copies each upload
 * into the room's store, then posts; a retry of the same id reuses the
 * first card's photos and copies nothing. Copies are removed only when no
 * card was written: a full queue or a failed flush leaves the card, and its
 * photos, for the retry. Synchronous from the lookup to the post.
 */
export function factoryPhoneMessage(payload: MoaWakePayload, deps: FactoryPhoneDeps): MoaWakeResult | null {
  const settings = deps.settings();
  if (!settings.enabled) return null;
  const writer = deps.writer();
  const ports = deps.ports();
  // Not started yet (the first seconds after launch): retryable.
  if (!writer || !ports.wakes) return { ok: false, code: 'busy' };
  let enabledBots: BotProfile[] = [];
  try {
    // The owner's phone reaches a guest workspace's bots too;
    // postHumanMessage holds the boundary.
    enabledBots = enabledBotsIncludingGuest(ports.bots);
  } catch {
    enabledBots = [];
  }
  const target = phoneMessageTarget(payload, enabledBots, settings, ports);
  if ('code' in target) return { ok: false, code: target.code };
  const actor = crypto.createHash('sha256').update(payload.actor).digest('hex').slice(0, 16);
  const clientPostId = `phone:${actor}:${payload.clientMessageId}`.slice(0, ROOM_LIMITS.CLIENT_ID_MAX);
  const uploads = payload.attachments ?? [];
  // A retry posts nothing new: the room answers with the id's first card and
  // queues that card's wakes. An id whose first card says other words (its
  // body as the room stored it, secrets redacted), sits in another thread or
  // carries other photos is a reused id, never that card's retry: the daemon
  // released the id when a queue was full, so it can come back here with
  // another message.
  const prior = writer.find(target.workspaceId, (c) => c.clientPostId === clientPostId);
  // The text is processed whole and shortened last, as the room does for
  // short text.
  const whole = redactStoredSecrets(payload.text);
  const words = whole.trim() ? capBody(whole) : '';
  if (prior && (prior.threadId !== target.threadId || (prior.body ?? '') !== words || !sameUploads(prior.attachments, uploads))) {
    return { ok: false, code: 'id_reused' };
  }
  let attachments: RoomAttachment[] = prior?.attachments ?? [];
  const imported: string[] = [];
  if (!prior && uploads.length > 0) {
    const store = deps.attachments ? deps.attachments() : getRoomAttachmentStore();
    if (!store) return { ok: false, code: 'busy' };
    for (const upload of uploads) {
      const r = store.importUpload(target.workspaceId, upload);
      if (!r.ok) {
        store.remove(target.workspaceId, imported);
        return r.reason === 'full' ? { ok: false, code: 'attachments_full' } : { ok: false, code: 'attachment_refused', reason: r.reason };
      }
      imported.push(r.attachment.id);
      attachments = [...attachments, r.attachment];
    }
  }
  const photoOnly = !words && attachments.length > 0;
  const r = postHumanMessage(writer, ports, {
    workspaceId: target.workspaceId,
    threadId: target.threadId,
    title: photoOnly ? photoPlaceholderTitle(attachments.length) : oneLine(whole, ROOM_LIMITS.TITLE_MAX) || 'Message',
    ...(words ? { body: words } : {}),
    // The card holds a capped copy; the bot's wake carries the whole message.
    wakeText: photoOnly ? PHOTO_ONLY_WAKE_TEXT : payload.text,
    ...(target.toBotId ? { toBotId: target.toBotId } : {}),
    clientPostId,
    source: 'phone',
    ...(attachments.length > 0 ? { attachments } : {}),
  });
  // Photos only the card can hold: none written (or another card answered),
  // so these copies are no card's.
  const kept = 'card' in r && r.card ? new Set((r.card.attachments ?? []).map((a) => a.id)) : new Set<string>();
  const orphans = imported.filter((id) => !kept.has(id));
  if (orphans.length > 0) (deps.attachments ? deps.attachments() : getRoomAttachmentStore())?.remove(target.workspaceId, orphans);
  // The card is up but a queue took no wake, even past its cap: a retryable
  // refusal, so the phone sends the same id again and that retry queues the
  // missing wakes once (postHumanMessage).
  if (!r.ok) return r.code === 'queue_full' ? { ok: false, code: 'busy' } : { ok: false, code: payload.threadId !== undefined ? 'room_refused' : 'hq_unknown' };
  // A first send or a retry: the message's wakes are queued (or already ran).
  if (r.wakeId) return { ok: true, accepted: true, queued: true };
  // A retry whose card names no bot that is still on.
  return { ok: false, code: 'duplicate' };
}

/** The bot's words for a message that is only photos. */
export const PHOTO_ONLY_WAKE_TEXT = '(The owner sent only photos, no words.)';

/** Whether a stored card's photos came from exactly these uploads, in order. */
function sameUploads(stored: readonly RoomAttachment[] | undefined, uploads: readonly MoaWakeAttachment[]): boolean {
  const had = (stored ?? []).map((a) => a.upload ?? '');
  return had.length === uploads.length && had.every((name, i) => name === uploads[i]!.uploadId);
}

/** Where a phone message goes: the phone bot's 1:1, or the conversation the
 *  payload names, or why it cannot go there. */
function phoneMessageTarget(
  payload: MoaWakePayload,
  enabledBots: readonly BotProfile[],
  settings: { phoneBotId?: string },
  ports: Partial<FactoryRoomPorts>,
): { workspaceId: string; threadId: ThreadId; toBotId?: string } | { code: MoaWakeRefusalCode } {
  if (payload.workspaceId === undefined || payload.threadId === undefined) {
    // The bot the phone talks to (phoneBot.ts): pinned, else a Coordinator,
    // else the oldest enabled bot.
    const bot = phoneBot(enabledBots, settings);
    if (!bot) return { code: 'hq_missing' };
    // The phone's chat with its bot is that bot's 1:1, as on the desktop.
    return { workspaceId: bot.workspaceId, threadId: dmThreadId(bot.id), toBotId: bot.id };
  }
  const { workspaceId } = payload;
  const threadId = parseThreadId(payload.threadId);
  if (!threadId) return { code: 'group_missing' };
  const dmBot = dmThreadBot(threadId);
  if (dmBot) {
    let bot: BotProfile | null = null;
    try {
      bot = ports.bots?.get(dmBot) ?? null;
    } catch {
      bot = null;
    }
    if (!bot || bot.workspaceId !== workspaceId) return { code: 'bot_missing' };
    if (!bot.enabled || !enabledBots.some((b) => b.id === bot.id)) return { code: 'bot_off' };
    return { workspaceId, threadId, toBotId: bot.id };
  }
  let group: BotGroup | null = null;
  try {
    group = ports.groups?.byThread(workspaceId, threadId) ?? null;
  } catch {
    group = null;
  }
  if (!group) return { code: 'group_missing' };
  // As the desktop: a group with no bot on takes no message.
  if (!enabledBots.some((b) => b.workspaceId === workspaceId && group.memberIds.includes(b.id))) return { code: 'group_off' };
  return { workspaceId, threadId };
}

/**
 * The phone's answer once the message's wake is on disk (a restart then still
 * runs it), as the desktop's owner message waits. A failed write answers a
 * retryable `busy`: the same message id posts the same card and its one wake
 * again, and that retry writes it.
 */
export async function factoryPhoneMessageSaved(payload: MoaWakePayload, deps: FactoryPhoneDeps): Promise<MoaWakeResult | null> {
  const r = factoryPhoneMessage(payload, deps);
  if (!r?.ok) return r;
  const wakes = deps.ports().wakes;
  if (!wakes?.flush) return r;
  try {
    await wakes.flush();
  } catch (err) {
    console.warn(`[factory] phone message wake not on disk: ${String(err)}`);
    return { ok: false, code: 'busy' };
  }
  return r;
}

// ── Tasks: views, stop ─────────────────────────────────────────────────────

type Daemon = Pick<NonNullable<ReturnType<FactoryHostDeps['getDaemonClient']>>, 'rpc'>;

/** A daemon RPC as a plain function, or null without a daemon. */
export function daemonRpc(client: () => Daemon | null): ((method: string, params?: unknown) => Promise<unknown>) | null {
  const c = client();
  return c ? (method, params) => c.rpc(method as never, params as Record<string, unknown> | undefined) : null;
}

/** A stop that met an unknown workspace tree (the app is still loading its
 *  workspaces) and found WSL panes started in the task folder that it could
 *  not judge (no session record names the task): those were left alone, the
 *  rest was stopped (`workers`). Its caller reports the stop partial with
 *  WORKSPACES_LOADING_MESSAGE, so the owner stops again in a moment. */
export class WorkerStopPendingError extends Error {
  readonly code = WORKSPACES_LOADING;
  constructor(
    readonly workers: number,
    readonly pendingSessionIds: readonly string[],
  ) {
    super(`the app is still loading its workspaces; stop again in a moment (${pendingSessionIds.length} WSL pane(s) in the task folder were left alone)`);
    this.name = 'WorkerStopPendingError';
  }
}

export interface StopTaskWorkerOpts {
  agentsOnly?: boolean;
  platform?: NodeJS.Platform;
  /** A pane's bot worker session record (botWorkerSessionRecord): with the
   *  tree unknown, a WSL pane is the task's worker only when its record
   *  names the task. Absent: none is identified. */
  sessionRecordOf?: WorkerSessionRecordOf;
}

/** Stop the processes of a bot task's worker: the daemon sessions of its
 *  workspace started in its worktree (a research task's scratch folder), the
 *  folder kept. Each pane's agent and everything below it first (the daemon's
 *  session.stopAgent: asked to exit, killed after a grace, checked gone),
 *  then the pane itself, checked gone (stopSessionsInDir). `workspacePtys`:
 *  the panes a workspace owns, null when the workspace tree is not known.
 *  A pane in another workspace, such as a terminal the owner opened in the
 *  folder, is never touched. An unknown tree (right after start-up, a daemon
 *  reconnect): a session started in the folder counts, but a WSL pane only
 *  when its bot worker session record names the task (#2267); the folder
 *  match alone cannot tell the worker from a WSL terminal the owner opened
 *  there. Any other WSL pane in the folder is left alone, and the stop throws
 *  WorkerStopPendingError after stopping the rest (its `workers`), so its
 *  caller reports it partial: a stop once the tree is known reaches it.
 *  `agentsOnly` (the re-stop of a task stopped before): only a leftover
 *  agent is stopped; a pane is closed only when it still runs an agent the
 *  daemon cannot stop by itself (Codex, WSL, an exec unit), so a plain
 *  shell the owner kept stays.
 *  How many workers were confirmed stopped: panes that ran an agent (the
 *  daemon's `agentProcessAlive`, or a claude this call stopped) whose agent
 *  or pane this call confirmed gone; a pane with no agent, such as a plain
 *  shell, does not count. A WSL pane running its launched worker
 *  (isWslWorkerPane: its Linux agent is not always attributed) counts as
 *  running one; a plain WSL shell at its prompt does not. Throws when one
 *  was not stopped. */
export async function stopTaskWorker(
  entry: LedgerEntry,
  client: () => Daemon | null,
  workspacePtys?: (workspaceId: string) => readonly string[] | null,
  opts: StopTaskWorkerOpts = {},
): Promise<number> {
  // Bot tasks only; a task another PC runs has no pane here to stop.
  if (isRemoteTask(entry)) return 0;
  const rpc = daemonRpc(client);
  if (!rpc) throw new Error('the daemon is not connected');
  const worktree = await taskFolderFromMissions(rpc, entry);
  if (!worktree) throw new Error('the task worktree is not known');
  const own = workspacePtys?.(entry.taskWorkspaceId) ?? null;
  type Session = WorkerSessionInfo & { pid?: number };
  // An unknown tree: a WSL pane is the task's only when its bot worker
  // session record names the task. The reclaim record is not consulted: it
  // can list a pane the owner opened in the folder.
  const identified = (x: Session): boolean => isTaskOwnWorkerPane(x, entry.id, [], opts.sessionRecordOf);
  const agentsOnly = opts.agentsOnly === true;
  let unidentifiedWsl: Session[] = [];
  const listSessions = async (): Promise<Session[]> => {
    const sessions = await rpc('daemon.listSessions', {});
    const all = Array.isArray(sessions) ? (sessions as Session[]) : [];
    if (own) return all.filter((x) => own.includes(x.id));
    unidentifiedWsl = all.filter((x) => !!x.wslTarget && !identified(x));
    return all.filter((x) => !x.wslTarget || identified(x));
  };
  const before = await listSessions();
  // The WSL panes in the folder this stop cannot judge and would act on
  // (agentsOnly: only one still running a worker): left alone.
  const unjudged = unidentifiedWsl.filter((x) => !agentsOnly || x.agentProcessAlive === true || isWslWorkerPane(x));
  const leftAlone = unjudged.length > 0
    ? await sessionsStartedIn([worktree], { listSessions: async () => unjudged, platform: opts.platform })
    : [];
  const agentLive = new Set(before.filter((x) => x.agentProcessAlive === true || isWslWorkerPane(x)).map((x) => x.id));
  const stoppedAgents = new Set<string>();
  for (const id of await sessionsStartedIn([worktree], { listSessions: async () => before, platform: opts.platform })) {
    const r = (await rpc('session.stopAgent', { sessionId: id })) as { ok?: boolean; stopped?: boolean; code?: string } | null;
    if (r?.ok === true && r.stopped === true) stoppedAgents.add(id);
    // Gone already, or a pane whose agent the daemon cannot stop this way
    // (WSL, an exec unit): the pane's own stop below ends it.
    if (r?.ok !== true && r?.code !== 'no_session' && r?.code !== 'unsupported') {
      throw new Error(`the agent in ${id} was not stopped (${r?.code ?? 'no answer'})`);
    }
  }
  // agentsOnly: only panes still running an agent the stop above did not
  // reach are closed; every other pane stays.
  const stopped = await stopSessionsInDir(worktree, {
    listSessions: agentsOnly
      ? async () => (await listSessions()).filter((x) => agentLive.has(x.id) && !stoppedAgents.has(x.id))
      : listSessions,
    destroySession: async (id) => {
      const c = client();
      if (!c) throw new Error('the daemon is not connected');
      return destroyedTreeOf(await c.rpc('daemon.destroySession' as never, { id, killTree: true }, { timeoutMs: TREE_DESTROY_TIMEOUT_MS }));
    },
    isAlive: isPidAlive,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (message) => console.warn(message),
    platform: opts.platform,
  });
  if (stopped.length > 0) console.log(`[factory] stopped ${stopped.length} session(s) of task ${entry.id}`);
  const workers = new Set([...stoppedAgents, ...stopped.filter((id) => agentLive.has(id))]);
  if (agentsOnly && workers.size > 0) console.log(`[factory] stopped ${workers.size} leftover agent(s) of task ${entry.id}`);
  if (leftAlone.length > 0) {
    console.warn(`[factory] stop of task ${entry.id}: the workspace tree is not known; ${leftAlone.length} WSL pane(s) in its folder were left alone`);
    throw new WorkerStopPendingError(workers.size, leftAlone);
  }
  return workers.size;
}

/** The panes (daemon sessions) a workspace owns, stashed ones included; []
 *  for a workspace that is not open; null while the tree is not known. */
function taskWorkspacePtys(workspaceId: string): readonly string[] | null {
  const entries = getWorkspaceMirror().getEntries();
  if (!entries) return null;
  const e = entries.find((x) => x.id === workspaceId);
  return e && Array.isArray(e.ptyIds) ? e.ptyIds : [];
}

/** The PR facts in the fact log's window, oldest first. */
export function prFactsOf(log: unknown): Fact[] {
  return resolveFactsWhere(log, (f) => f.kind === 'pr.opened' || f.kind === 'pr.merged' || f.kind === 'pr.closed', 50_000);
}

/** A bot's task left `input_required` (its worker went on, reported or
 *  ended). Pure. */
export function botTaskStoppedWaiting(t: { from: string | null; to: string; entry: { dispatch?: { origin?: { kind?: string } } } }): boolean {
  return t.from === 'input_required' && t.to !== 'input_required' && t.entry.dispatch?.origin?.kind === 'bot';
}

/** The app's UI locale (what the renderer last saved), else the OS one. */
function uiLocaleNow(): string {
  try {
    // Lazy so importing this module never drags electron into a test process.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron');
    return readUiLocale(app.getPath('userData'), app.getLocale());
  } catch {
    return 'en';
  }
}

// ── Module ─────────────────────────────────────────────────────────────────

export function createFactoryWiring(deps: Pick<FactoryHostDeps, 'wmuxDir'> & Partial<Pick<FactoryHostDeps, 'getDaemonClient' | 'getMainWindow' | 'fanOutService'>>): FactoryModuleHandle {
  const settings = (): FactorySettings => getFactorySettings();
  let ownerLogin: string | null = null;
  /** The owner's glab login per GitLab host, refreshed with ownerLogin. */
  const gitlabLogins = new Map<string, string>();
  let loginTimer: NodeJS.Timeout | null = null;
  let disposed = false;
  // A worker lifecycle host comes (below, on start): its holder set ends the
  // bots' worker runs, so from now on no row end does (workerRunEnds.ts).
  if (deps.getDaemonClient) setWorkerStopsConfirmed(true);
  const refreshLogin = async (): Promise<void> => {
    let bots: BotProfile[] = [];
    try {
      bots = getBotDirectory()?.listEnabled() ?? [];
    } catch {
      bots = [];
    }
    const { host, cwd } = ownerLoginTarget(bots);
    const { signedInLogin } = await import('../github/hostLane');
    const login = await signedInLogin(host, cwd).catch(() => null);
    if (login) ownerLogin = login;
    const { glabPrService } = await import('../github/GlabPrService');
    await refreshGitlabLogins(gitlabLoginTargets(bots), gitlabLogins, (h, c) => glabPrService.loginOrSignOut(h, c));
  };

  const cursor = new TriggerCursor(path.join(deps.wmuxDir(), 'factory', TRIGGER_CURSOR_FILENAME));
  let routed: { log: FactLogApi; view: FactLogApi } | null = null;
  const triggerLog = (): FactLogApi | undefined => {
    const log = getFactLog();
    if (!log) return undefined;
    if (routed?.log !== log) routed = { log, view: routedFactLog(log as FactLogApi & { latestSeq?: () => number }, cursor) };
    return routed.view;
  };
  const bots = (): BotDirectoryApi | undefined => getBotDirectory() ?? undefined;
  const trust = factoryTrust(settings, () => ownerLogin, (host) => gitlabLogins.get(host) ?? null);

  setFactoryTriggerPorts(() => ({
    factLog: triggerLog(),
    wakes: getWakeQueue() ?? undefined,
    bots: bots(),
    trust,
    factoryEnabled: () => settings().enabled,
  }));

  const hooks = bufferedBotHooks(onBotHook);
  const roomPorts = (): Partial<FactoryRoomPorts> => ({
    factLog: getFactLog() ?? undefined,
    wakes: getWakeQueue() ?? undefined,
    bots: bots(),
    botHooks: hooks,
    currentWakeThread,
    currentWake: runningWakeOf,
    groups: getGroupStore() ?? undefined,
  });
  setFactoryRoomPorts(roomPorts);

  const contextPorts = (dmReader: string, turnThread?: ThreadId): WakeContextPorts => ({
    cards: (workspaceId, threadId, limit, sinceSeq) => wakeRoomCards(getRoomWriter(), workspaceId, threadId, limit, sinceSeq, dmReader),
    findCard: (workspaceId, match) => getRoomWriter()?.find(workspaceId, match, { dmReader, turnThread }) ?? null,
    // Another bot's 1:1 stays out of this too.
    ownerWordsElsewhere: (workspaceId) => {
      const c = getRoomWriter()?.find(workspaceId, (x) => x.kind === 'human' && x.actor.kind === 'human' && !inAnotherBotsDm(x.threadId, dmReader));
      return c ? c.body?.trim() || c.title : null;
    },
    // One asked in a thread the bot does not read is not told to it, but for
    // what the owner said about a PR or an issue: that is the room's.
    approvals: (workspaceId) => {
      const rows = getApprovalService()?.listForWake(workspaceId) ?? [];
      const writer = getRoomWriter();
      const hidden = writer?.threadReader(workspaceId, dmReader, turnThread);
      return rows.filter((r) => r.botId === dmReader || r.prNumber !== undefined || r.issueNumber !== undefined || !writer || !hidden
        || (r.threadId && r.threadId !== GENERAL_THREAD ? hidden(r.threadId as ThreadId) === null : writer.readsGeneral(workspaceId, dmReader, r.createdAt)));
    },
    botName: (botId) => getBotDirectory()?.get(botId)?.name || null,
    uiLocale: uiLocaleNow,
    group: (workspaceId, threadId) => getGroupStore()?.byThread(workspaceId, threadId) ?? null,
  });
  setSignedInStaysOut(webApart);
  // Here, not in a module's start: the first turn after a launch asks already.
  setSavedTextFolders((origin) => getSavedFrom(deps.wmuxDir()).foldersOf(origin));
  setBotRuntimePorts({
    rememberedFolders: (bot) => foldersAtStart(deps.wmuxDir(), bot),
    jobFolders: (botId) => foldersOfJob(deps.wmuxDir(), botId),
    routineFolders: (botId, id) => foldersOfRoutine(deps.wmuxDir(), botId, id),
    resolveFacts: (ids) => resolveFactsFrom(getFactLog(), ids),
    resolveHandoff: summarizeHandoff,
    taskHandoff: (item) => taskWakeHandoff(item.reason, (id) => getTaskLedger().get(id)),
    readThreadTail: (workspaceId, threadId, n, opts) => threadTail(getRoomWriter(), workspaceId, threadId, n, opts),
    wakeGuest: (item) => getWakeTaint()?.wakeGuest(item) ?? 'unknown',
    wakeContext: (profile, item, renewedAt) => ({ ...wakeContext(contextPorts(profile.id, item.threadId), profile, item, renewedAt), startedBefore: startedBefore(item) }),
    wakeImages: (profile, item) => wakeImagesOf(getRoomWriter(), getRoomAttachmentStore(), profile, item),
    offerFreshRun: (profile, item, conversation) => offerFreshRun(getRoomWriter(), profile, item, conversation),
    ownerWords: (item) => ownerWordsOf(item, getRoomWriter(), (id) => getHandoffRouter()?.get(id), getWakeQueue()?.list?.() ?? []),
    addNow: (profile, item) => addNowOf(item, profile.id, getRoomWriter(), getWakeQueue()?.list?.() ?? []),
    onTurnDone: (profile, item) => {
      placeSources(profile.id, getRoomWriter());
      void getHandoffRouter()?.closeAnsweredInChat(profile.id, item);
    },
    // The runtime starts before these modules (modules.ts): a wake restored
    // at launch waits for its handoff, thread and routine to be readable.
    // The taint tracker too: no turn's conversation is marked by a guess
    // (BotRuntime.ts taintReady waits for it past this wait as well).
    contextReady: () => getRoomWriter() !== null && getHandoffRouter() !== null && getRoutineStore() !== null && getWakeTaint() !== null && fileWatchReady() && pageWatchReady(),
    // A bot on My Hermes (myHermesTurn.ts): its 1:1 chat must hold no other
    // bot's or guest's card, and a wake it is not sent says why there.
    postApartResults: (profile, item, factIds, files) => postApartResults({
      writer: getRoomWriter, task: (id) => getTaskLedger().get(id), factTask: (id) => resolveFactsFrom(getFactLog(), [id])[0]?.ref?.taskId ?? null, fileStore: getRoomFileStore, taskRoot: (id) => botResearchRoot(deps.wmuxDir(), id),
    }, profile, item, factIds, files),
    runOfAnswer: (handoffId) => {
      const taskId = getHandoffRouter()?.answerTask(handoffId);
      return (taskId && getTaskLedger().get(taskId)?.dispatch?.routineRun) || null;
    },
    routineStopped,
    noteRoutineStopped: (profile, item) => noteRoutineStopped(getRoomWriter(), profile, item),
    noteWebApart: (profile, item, conversation, facts) => {
      noteWebApart(getRoomWriter(), profile, item, conversation, facts);
      if (item.reason.kind === 'handoff' || item.reason.kind === 'mention') getHandoffRouter()?.sendBackApart({ workspaceId: profile.workspaceId, botId: profile.id, role: profile.role }, item.reason.handoffId);
    },
    ownHermesRoomClean: (profile) => ownHermesRoomClean(getRoomWriter(), profile.workspaceId, profile.id),
    noteOwnHermesRefusal: (profile, item, why, code) => {
      noticeBot({ factLog: getFactLog, wakes: getWakeQueue }, {
        quiet: true,
        card: true,
        botId: profile.id,
        workspaceId: profile.workspaceId,
        key: `my-hermes-refused:${item.id}`,
        topic: 'wake.refused',
        title: why,
        ...(item.threadId ? { threadId: item.threadId } : {}),
        // The English title stays for a reader that does not know the code.
        ...(code ? { notice: { code: 'wake.refused', args: { refusal: code } } } : {}),
      });
    },
  });

  const offHookFacts = onBotHook((ev) => {
    const draft = factFromBotHook(ev);
    if (!draft) return;
    try {
      getFactLog()?.append(draft);
    } catch (err) {
      console.warn(`[factory] ${ev.type} fact not written: ${String(err)}`);
    }
  });

  // The room's photo store: swept by age once at start (roomAttachments.ts).
  const photos = new RoomAttachmentStore({
    root: path.join(deps.wmuxDir(), 'factory', ROOM_ATTACHMENTS_DIRNAME),
    uploadsDir: path.join(deps.wmuxDir(), 'uploads', 'phone'),
  });
  photos.sweep();
  setRoomAttachmentStore(photos);
  // The files bots attach to their cards: swept by age once the rooms start,
  // since the sweep keeps every file a kept card lists (roomFiles.ts).
  const roomFiles = new RoomFileStore({
    root: path.join(deps.wmuxDir(), 'factory', ROOM_FILES_DIRNAME),
    // An old file stays while a kept card (an open one) still lists it.
    referenced: (workspaceId) => getRoomWriter()?.fileIds(workspaceId) ?? null,
  });
  setRoomFileStore(roomFiles);
  setFactoryPhoneMessageHandler((payload) => factoryPhoneMessageSaved(payload, { settings, writer: getRoomWriter, ports: roomPorts }));
  // A guest bot's post: its card, and the wakes it names once they are on
  // disk. A wake that is not is `busy`: the guest's retry of the same message
  // id queues it again (postGuestMessage) and writes it.
  setGuestPostHandler(async (payload) => {
    const r = postGuestMessage(payload, { enabled: () => settings().enabled, writer: getRoomWriter, ports: roomPorts });
    if (r.ok && r.woke.length > 0) {
      try {
        await roomPorts().wakes?.flush?.();
      } catch (err) {
        console.warn(`[factory] guest wake not on disk: ${String(err)}`);
        return { ok: false, code: 'busy' };
      }
    }
    return r;
  });

  const morning = new MorningSchedule({
    file: path.join(deps.wmuxDir(), 'factory', MORNING_SCHEDULE_FILENAME),
    settings,
    // The roles module (loaded with every factory module) holds the live
    // ports; read when the schedule fires, after every module started.
    fire: async (scheduleId, day) => fireMorningReport(scheduleId, (await import('./roles')).morningReportPorts(deps.wmuxDir()), day),
    reportedOn: (day) => resolveFactsWhere(getFactLog(), (f) => f.kind === 'schedule.fired' && f.ref?.scheduleId === MORNING_SCHEDULE_ID && reportDay(f) === day).length > 0,
  });

  let offVerdicts: (() => void) | null = null;
  const offTasks: Array<() => void | Promise<void>> = [];
  const daemon = (): Daemon | null => deps.getDaemonClient?.() ?? null;

  /** The Bots page re-reads its bots (and their tasks) on any BOT_EVENT. */
  const pushBotsChanged = (botId?: string): void => {
    try {
      const win = deps.getMainWindow?.();
      if (win && !win.isDestroyed()) win.webContents.send(BOT_EVENT, { type: 'bots-changed', ...(botId ? { botId } : {}) });
    } catch {
      /* best effort */
    }
  };

  /** No holder set ends the bots' worker runs: the row's end does again,
   *  and the rows that ended meanwhile end theirs now (workerRunEnds.ts). */
  const handBackWorkerRuns = (): void => {
    setWorkerStopsConfirmed(false);
    const store = getBotStore();
    if (!store) return;
    try {
      endRunsOfEndedRows({
        bots: () => store.list({}).map((b) => b.id),
        usageOf: (botId) => store.usageOf(botId),
        mutateUsage: (botId, fn) => store.mutateUsage(botId, fn),
        row: (taskId) => getTaskLedger().get(taskId),
      }, Date.now());
    } catch (err) {
      console.warn(`[factory] worker runs of ended tasks not ended: ${String(err)}`);
    }
  };
  // Set once the worker lifecycle host's import is on its way.
  let lifecycleComing = false;

  const handle: FactoryModuleHandle = {
    start() {
      if (disposed) return;
      // Verify tasks whose bot verdict is recorded stop counting as workers
      // and are closed in the ledger.
      const verdicted = new VerdictedTasks(path.join(deps.wmuxDir(), 'factory', VERDICTED_TASKS_FILENAME));
      verdicted.load();
      setVerdictedTasks(verdicted);
      const ledger = getTaskLedger();
      offVerdicts = installVerifyTaskClose({ ledger, verdicted, onRecorded: onPrVerdictRecorded, onTransition: (fn) => ledger.onTransition(fn) });
      // A bot task that stops waiting for input: its bot's questions about
      // it close (handoffRouter.ts closeTaskQuestions).
      offTasks.push(ledger.onTransition((t) => {
        if (botTaskStoppedWaiting(t)) void getHandoffRouter()?.closeTaskQuestions(t.entry.id).catch(() => undefined);
        // A task that is over waits for no answer. One that failed or was
        // cancelled stays stopped, so that its bot does not go on with it; a
        // failed one taken up again is asked about again, or for the first
        // time when it failed before it could be.
        if (t.entry.dispatch?.origin.kind !== 'bot') return;
        writeCancelledReport(getRoomWriter(), t, getBotDirectory() ?? undefined);
        if (t.to === 'completed') void liftGateStop(t.entry.id);
        else if (t.to === 'cancelled' || t.to === 'failed') void getHandoffRouter()?.closeStopQuestion(t.entry.id).catch(() => undefined);
        else if (t.from === 'failed' && t.entry.sameFailure) void stopOnSameFailure(t.entry.id);
      }));
      // A task's branch (the Bots page, and the gate's merged PRs).
      const branches = new TaskBranchCache(async (owner) => {
        const rpc = daemonRpc(daemon);
        if (!rpc) throw new Error('the daemon is not connected');
        return rpc('task.mission.list', { verifiedWorkspaceId: owner });
      });
      // The task gate, once every module started (its restart catch-up
      // writes cards, and the rooms module starts after this one).
      const gateTimer = setImmediate(() => {
        if (disposed) return;
        offTasks.push(installTaskGate({
          stopRepeated: (taskId) => stopOnSameFailure(taskId),
          onTransition: (fn) => ledger.onTransition(fn),
          ledgerRow: (id) => ledger.get(id),
          openRows: () => ledger.list({ openOnly: true }),
          allRows: () => ledger.list({}),
          bot: (id) => getBotDirectory()?.get(id) ?? null,
          worktreeOf: (entry) => worktreeFromMissions(daemonRpc(daemon), entry),
          baseRef: (repoPath) => originDefaultRef(git, repoPath),
          runGate: async (input) => {
            const runner = getSharedTaskGateRunner();
            if (!runner) return { ok: false, status: 'refused', taskId: input.taskId, error: 'the task gate runner is not up yet' };
            return runner.run(input);
          },
          complete: (taskId) => completeCheckedTask(ledger, taskId),
          completeResearch: (taskId) => completeResearchTask(ledger, taskId),
          // A merged PR from a reported task's branch ends that task: the
          // host's list is the evidence (gh's runner and breaker on GitHub,
          // glab on GitLab: hostLane.ts); a pr.merged fact only checks again
          // sooner.
          onFact: (fn) => getFactLog()?.subscribe(fn) ?? (() => undefined),
          prsOfBranch: async (repoKey, branch, base) => {
            const { mergedOfBranch } = await import('../github/hostLane');
            const r = await mergedOfBranch(deps.wmuxDir(), repoKey, branch, base);
            if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
            return r.value;
          },
          defaultBranchOf: async (repoKey) => {
            const { defaultBranch } = await import('../github/hostLane');
            const r = await defaultBranch(deps.wmuxDir(), repoKey);
            if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
            return r.value;
          },
          headOf: async (worktreePath) => {
            const r = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], worktreePath);
            return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
          },
          branchOf: async (entry) => {
            const known = await branches.branches([entry]);
            return known.has(entry.id) ? known.get(entry.id) ?? null : undefined;
          },
          headMerged: (worktreePath, sha) => worktreeHeadMerged(git, worktreePath, sha),
          completeMerged: (taskId, pr, checkedRev) => completeMergedTask(ledger, taskId, pr, checkedRev),
          // A task with no commits beyond its base is not gated.
          noChanges: liveNoChangesCheck({
            rpc: () => daemonRpc(daemon),
            wmuxDir: deps.wmuxDir,
            botRepoKey: (botId) => getBotDirectory()?.get(botId)?.repo?.repoKey,
            botRepoPath: (botId) => getBotDirectory()?.get(botId)?.repo?.repoPath,
            botOriginPin: (botId) => getBotDirectory()?.get(botId)?.repo?.originPin,
            recordOriginPin: (taskId, pin) => ledger.recordOriginPin(taskId, pin),
          }),
          recordNoChanges: (taskId, detail, headSha) => recordNoChangesGate(ledger, taskId, detail, Date.now, headSha),
          wake: (input) => {
            const q = getWakeQueue();
            if (!q) console.info(`[factory] wake queue not running; ${input.botId} was not woken`);
            return q?.enqueue(input) ?? null;
          },
          note: (workspaceId, threadId, title, body, key, notice) => {
            const writer = getRoomWriter();
            if (!writer || gateCardNoted((ws, m) => writer.find(ws, m), workspaceId, threadId, key)) return;
            writer.append({ workspaceId, threadId, kind: 'fact', actor: { kind: 'system' }, title, body, ...(notice ? { notice } : {}) }, { clientPostId: key });
          },
          noted: (workspaceId, threadId, key) => {
            const writer = getRoomWriter();
            return gateCardNoted(writer ? (ws, m) => writer.find(ws, m) : null, workspaceId, threadId, key);
          },
        }));
      });
      offTasks.push(() => clearImmediate(gateTimer));
      // A worker's life after its answer: the report nudge, the reclaim of an
      // ended task's worker and its resume, the agent budget.
      if (deps.getDaemonClient) lifecycleComing = true;
      if (deps.getDaemonClient) void import('./workerLifecycleHost')
        .then((m) => {
          if (disposed) return;
          offTasks.push(m.startWorkerLifecycle({ wmuxDir: deps.wmuxDir, getDaemonClient: deps.getDaemonClient, getMainWindow: deps.getMainWindow, fanOutService: deps.fanOutService }));
        })
        .catch((err) => {
          console.warn(`[factory] worker lifecycle not started: ${String(err)}`);
          handBackWorkerRuns();
        });
      setBotTaskSources({
        rows: () => ledger.list({}),
        workerState: (taskId) => reclaimedWorkerState(getWorkerResumePorts()?.store.get(taskId) ?? null),
        workerWorkspace: (taskId) => {
          const rec = getWorkerResumePorts()?.store.get(taskId);
          return rec ? workerWorkspaceOf(rec) : null;
        },
        folderKept: (taskId) => getTaskFolderPorts()?.store.get(taskId)?.state === 'kept_dirty',
        waiting: () => getAgentSlots()?.waiting() ?? [],
        starting: () => getAgentSlots()?.starting() ?? [],
        branches: (rows) => branches.branches(rows),
        prFacts: () => prFactsOf(getFactLog()),
      });
      const stopPorts: FactoryStopPorts = {
        runtime: getBotRuntime,
        botIds: () => getBotStore()?.list({}).map((b) => b.id) ?? [],
        ledger,
        gates: getSharedTaskGateRunner,
        stopWorker: (entry, opts) => stopTaskWorker(entry, daemon, taskWorkspacePtys, { ...opts, sessionRecordOf: (id) => botWorkerSessionRecord(id) }),
        isOff: () => !settings().enabled,
        pauseRoutines: (botId, resting) => getRoutineStore()?.pauseFor(botId, 'stop', resting) ?? 0,
        blockWorkflows: (botId) => getBotWorkflowStore()?.blockFor(botId) ?? Promise.resolve(0),
        stopResumed: async (botId) => {
          const p = getWorkerResumePorts();
          return p ? stopResumedWorkers(p, botId) : 0;
        },
        stopResumedTask: async (taskId) => {
          const p = getWorkerResumePorts();
          return p ? stopResumedWorker(p, taskId) : { stopped: 0, failed: 0, taskIds: [] };
        },
        // #2388: under the task's cancelled card, the pane the stop left
        // running and why.
        noteLeftRunning: (row, reason) => {
          getRoomWriter()?.append({
            workspaceId: row.ownerWorkspaceId, threadId: taskThreadOf(row), kind: 'fact', actor: { kind: 'system' },
            title: `Left running: ${row.title || row.id}`, body: reason, refs: { taskId: row.id },
          });
        },
      };
      setFactoryStopPorts(stopPorts);
      // The owner's Apply to my checkout: a bot task's changes, unstaged, in
      // the bot's repository folder (taskApply.ts).
      setTaskApplyPorts({
        row: (taskId) => ledger.get(taskId),
        botRepoPath: (botId) => getBotDirectory()?.get(botId)?.repo?.repoPath,
        taskBranch: async (entry) => (await taskMissionFromMissions(daemonRpc(daemon), entry))?.branch ?? null,
        noHooksDir: path.join(deps.wmuxDir(), 'factory', 'no-hooks'),
        scratchDir: path.join(deps.wmuxDir(), 'factory', 'apply'),
      });
      offTasks.push(installLateStopSweep({ ...stopPorts, onTransition: (fn) => ledger.onTransition(fn) }));
      offTasks.push(ledger.onTransition((t) => {
        if (t.entry.dispatch?.origin.kind === 'bot') pushBotsChanged(t.entry.dispatch.origin.botId);
      }));
      offTasks.push(onGateStopChanged(pushBotsChanged));
      const offPrFacts = getFactLog()?.subscribe((f) => {
        if (f.kind === 'pr.opened' || f.kind === 'pr.merged' || f.kind === 'pr.closed') pushBotsChanged();
      });
      if (offPrFacts) offTasks.push(offPrFacts);
      morning.start();
      void refreshLogin();
      loginTimer = setInterval(() => void refreshLogin(), OWNER_LOGIN_REFRESH_MS);
      loginTimer.unref?.();
    },
    async dispose() {
      disposed = true;
      setWorkerStopsConfirmed(false);
      // The worker lifecycle's stop settles once its last call counts are written.
      const writes: Array<Promise<void>> = [];
      for (const off of offTasks.splice(0)) {
        try {
          const done = off();
          if (done instanceof Promise) writes.push(done.catch(() => undefined));
        } catch {
          /* best effort */
        }
      }
      setBotTaskSources(null);
      setFactoryStopPorts(null);
      setTaskApplyPorts(null);
      offVerdicts?.();
      setVerdictedTasks(null);
      morning.dispose();
      if (loginTimer) clearInterval(loginTimer);
      loginTimer = null;
      offHookFacts();
      hooks.dispose();
      setFactoryPhoneMessageHandler(null);
      setGuestPostHandler(null);
      setRoomAttachmentStore(null);
      setRoomFileStore(null);
      cursor.flush();
      await Promise.all(writes);
    },
  };
  // A start that failed before the lifecycle host was on its way leaves no
  // holder set to end the runs.
  const startAll = handle.start;
  handle.start = () => {
    try {
      return startAll?.();
    } catch (err) {
      if (!lifecycleComing) handBackWorkerRuns();
      throw err;
    }
  };
  return handle;
}

registerFactoryRpcModule('wiring', (_router, deps) => createFactoryWiring(deps));
