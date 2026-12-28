// ─── Stopping bots from the Bots page ────────────────────────────────────
//
// Three verbs main owns: stop every bot (each running turn interrupted, every
// bot worker stopped, every queued gate cancelled), stop one bot (its turn
// and its workers) — both leave the bots resting until the owner resumes
// them, their routines quiet until then — and stop one task's worker (its task cancelled, the bot's
// turn and other work left alone). They reach the page through the factory
// bot port when it carries them, else through the preload's `factory`
// bridge —
//
//   factory: {
//     stopAll(): Promise<StopAllResult>
//     stopBot(botId: string): Promise<StopBotResult>
//     stopTask(taskId: string): Promise<StopTaskResult>
//   }
//
// The owner's New conversation for a bot rides the same port
// (`newConversation(botId)`).
//
// All are optional: a build without one shows no control for it.
import { useSyncExternalStore } from 'react';
import type { BotRoutine } from '../../../shared/botRoutine';
import { getFactoryBotPort, type FactoryBotPort, type FactoryBotRow } from '../Room/factoryPorts';

export interface StopAllResult { ok: boolean; botsInterrupted: number; workersStopped: number; gatesCancelled: number; botsRested?: number; message?: string }
export interface StopBotResult { ok: boolean; workersStopped: number; botsRested?: number; message?: string }
export interface StopTaskResult { ok: boolean; workersStopped: number; tasksCancelled?: number; code?: string; message?: string }
export interface NewConversationResult { ok: boolean; code?: string; message?: string }

export interface BotsStopPort {
  stopAll?(): Promise<StopAllResult>;
  stopBot?(botId: string): Promise<StopBotResult>;
  stopTask?(taskId: string): Promise<StopTaskResult>;
  newConversation?(botId: string): Promise<NewConversationResult>;
}

interface StopBridge {
  stopAll?: () => Promise<StopAllResult>;
  stopBot?: (botId: string) => Promise<StopBotResult>;
  stopTask?: (taskId: string) => Promise<StopTaskResult>;
  newConversation?: (botId: string) => Promise<NewConversationResult>;
}

function bridge(): StopBridge | null {
  const f = (globalThis as { electronAPI?: { factory?: unknown } }).electronAPI?.factory;
  return f && typeof f === 'object' ? (f as StopBridge) : null;
}

/** The stop verbs: the port's own when it has them, else the bridge's. */
export function botsStopPort(port?: FactoryBotPort & BotsStopPort): BotsStopPort {
  const p = (port ?? getFactoryBotPort()) as FactoryBotPort & BotsStopPort;
  const b = bridge();
  const stopAll = p.stopAll ? p.stopAll.bind(p) : b?.stopAll;
  const stopBot = p.stopBot ? p.stopBot.bind(p) : b?.stopBot;
  const stopTask = p.stopTask ? p.stopTask.bind(p) : b?.stopTask;
  const newConversation = p.newConversation ? p.newConversation.bind(p) : b?.newConversation;
  return { ...(stopAll ? { stopAll } : {}), ...(stopBot ? { stopBot } : {}), ...(stopTask ? { stopTask } : {}), ...(newConversation ? { newConversation } : {}) };
}

type T = (key: string, vars?: Record<string, string | number>) => string;

/** A failed stop's line, with main's reason (#2388: a pane left running,
 *  and why) when it gave one. */
function failedWith(line: string, message: string | undefined): string {
  return [line, message?.trim()].filter(Boolean).join(' ');
}

/** What Stop and rest asks before it stops one bot (`name`) or every bot
 *  (null): what stops, and how many routines go quiet and come back with
 *  Resume (one a park or an older build's stop already quieted too).
 *  `routines` undefined: not read (yet), so it says so without a count. Pure. */
export function restConfirmText(name: string | null, botIds: readonly string[], routines: readonly BotRoutine[] | undefined, t: T): string {
  const quiet = routines?.filter((r) => botIds.includes(r.botId) && (r.state === 'active' || (r.state === 'paused' && (r.paused?.reason === 'park' || (r.paused?.reason === 'stop' && !r.paused.stays))))).length;
  return [
    name === null ? t('botsPage.stop.allRestConfirm') : t('botsPage.stop.restConfirm', { name }),
    quiet === undefined ? t('botsPage.stop.routinesUnread') : quiet === 0 ? '' : quiet === 1 ? t('botsPage.stop.routinesOne') : t('botsPage.stop.routines', { count: quiet }),
  ].filter(Boolean).join(' ');
}

/** What Stop all's confirm adds when it also pauses routines of bots that
 *  are off: no Resume brings those back, so each stays paused until the
 *  owner resumes it. `allOff`: "Run bots" is off, so every bot is.
 *  `routines` undefined (not read): said while any bot is off. Pure. */
export function offRoutinesText(rows: readonly FactoryBotRow[], allOff: boolean, routines: readonly BotRoutine[] | undefined, t: T): string {
  // One that rests by an earlier Stop keeps its place while it is off.
  const off = rows.filter((r) => allOff || (!r.bot.enabled && !r.bot.parked?.byStop)).map((r) => r.bot.id);
  const pauses = routines
    ? routines.some((r) => off.includes(r.botId) && (r.state === 'active' || (r.state === 'paused' && (r.paused?.reason === 'park' || r.paused?.reason === 'off'))))
    : off.length > 0;
  return pauses ? t('botsPage.stop.routinesOff') : '';
}

/** The bots Stop all put to rest and the owner has not resumed: the page
 *  menu's Resume all is for them. Pure. */
export function restingByStopAll(rows: readonly FactoryBotRow[]): FactoryBotRow[] {
  return rows.filter((r) => r.bot.enabled && r.bot.parked?.byStop === 'all');
}

/** Resume every bot Stop all put to rest: one toast with how many came
 *  back, and one per refusal. Each is resumed only from the rest it is in
 *  now: one paused again while the others resume stays paused. */
export async function resumeAllBots(rows: readonly FactoryBotRow[], act: FactoryBotPort['act'], t: T, sink: ToastSink): Promise<void> {
  let resumed = 0;
  for (const { bot } of restingByStopAll(rows)) {
    try {
      const r = await act('resume', bot.id, bot.parked?.at);
      if (r.ok) resumed++;
      else if (r.code !== 'park_changed') sink.pushToast({ message: t('room.bot.actionFailed', { name: bot.name, reason: r.message ?? '' }), level: 'error' });
    } catch (err) {
      sink.pushToast({ message: t('room.bot.actionFailed', { name: bot.name, reason: err instanceof Error ? err.message : String(err) }), level: 'error' });
    }
  }
  if (resumed > 0) sink.pushToast({ message: t('botsPage.stop.resumedAll', { count: resumed }), level: 'info' });
}

/** What a stop did, in the owner's words: only the counts that are not
 *  zero, or that nothing was running; then that the bots rest, when main
 *  put any to rest (not while the bots are off). Pure. */
export function stopAllSummary(r: StopAllResult, t: T): string {
  if (!r.ok) return failedWith(t('botsPage.stop.failed'), r.message);
  const parts = [
    r.botsInterrupted > 0 ? t('botsPage.stop.botsInterrupted', { count: r.botsInterrupted }) : '',
    r.workersStopped > 0 ? t('botsPage.stop.workersStopped', { count: r.workersStopped }) : '',
    r.gatesCancelled > 0 ? t('botsPage.stop.gatesCancelled', { count: r.gatesCancelled }) : '',
  ].filter(Boolean);
  const line = parts.length > 0 ? t('botsPage.stop.done', { what: parts.join(', ') }) : t('botsPage.stop.nothing');
  return r.botsRested ? `${line}${/[.。]$/.test(line) ? '' : '.'} ${t('botsPage.stop.allRest')}` : line;
}

/** One bot's stop, in the owner's words. Pure. */
export function stopBotSummary(name: string, r: StopBotResult, t: T): string {
  if (!r.ok) return failedWith(t('botsPage.stop.failed'), r.message);
  const line = r.workersStopped > 0
    ? t('botsPage.stop.botStoppedWorkers', { name, count: r.workersStopped })
    : t('botsPage.stop.botStopped', { name });
  return r.botsRested ? `${line} ${t('botsPage.stop.botRests')}` : line;
}

/** One worker's stop (named by its task's title), in the owner's words:
 *  stopped, that its task had already ended, or that it could not be
 *  stopped, with main's reason. Pure. */
export function stopTaskSummary(task: string, r: StopTaskResult, t: T): string {
  if (!r.ok) return failedWith(t('botsPage.stop.workerFailed', { task }), r.message);
  return r.workersStopped > 0 || (r.tasksCancelled ?? 0) > 0
    ? t('botsPage.stop.workerStopped', { task })
    : t('botsPage.stop.workerAlreadyStopped', { task });
}

// The tasks whose Stop worker is under way or whose last stop was partial
// (main answered `partial`: the task may already be cancelled while its
// agent still runs). Stop worker stays offered for them, so the owner can
// stop again; a stop that went through clears the mark.
const unfinishedStops = new Set<string>();
const stopListeners = new Set<() => void>();

/** Mark (or clear) a task's Stop worker as not finished yet. */
export function markWorkerStopUnfinished(taskId: string, unfinished: boolean): void {
  if (unfinishedStops.has(taskId) === unfinished) return;
  if (unfinished) unfinishedStops.add(taskId);
  else unfinishedStops.delete(taskId);
  for (const fn of stopListeners) fn();
}

function subscribeStops(fn: () => void): () => void {
  stopListeners.add(fn);
  return () => { stopListeners.delete(fn); };
}

/** Whether a task's Stop worker is under way or was partial. */
export function useWorkerStopUnfinished(taskId: string | undefined): boolean {
  return useSyncExternalStore(subscribeStops, () => !!taskId && unfinishedStops.has(taskId));
}

/** What turning the bots off stopped, as main's settings write reports it
 *  (absent from a main that does not stop work on Off). */
export interface FactoryStoppedWork { workers: number; tasks: number; ok: boolean; message?: string }

/** The stop report a settings write answered with, when it carries one. */
export function stoppedWorkOf(result: unknown): FactoryStoppedWork | null {
  const w = result && typeof result === 'object' ? (result as { stoppedWork?: unknown }).stoppedWork : undefined;
  if (!w || typeof w !== 'object') return null;
  const r = w as Record<string, unknown>;
  if (typeof r.ok !== 'boolean' || typeof r.workers !== 'number' || typeof r.tasks !== 'number') return null;
  return { ok: r.ok, workers: r.workers, tasks: r.tasks, ...(typeof r.message === 'string' && r.message ? { message: r.message } : {}) };
}

interface ToastSink {
  pushToast: (toast: { message: string; level: 'info' | 'error'; action?: { label: string; onClick: () => void }; persist?: boolean }) => void;
}

/** Turning the bots off stopped their running work: say how many workers
 *  stopped (nothing when none was running), or that the stop failed, with
 *  Try again — the page's Stop all. */
export function toastStoppedWork(result: unknown, t: T, sink: ToastSink, stop: BotsStopPort = botsStopPort()): void {
  const w = stoppedWorkOf(result);
  if (!w) return;
  if (w.ok) {
    if (w.workers > 0) sink.pushToast({ message: t(w.workers === 1 ? 'settings.factory.offStoppedOne' : 'settings.factory.offStopped', { count: w.workers }), level: 'info' });
    return;
  }
  const stopAll = stop.stopAll;
  sink.pushToast({
    message: failedWith(t('settings.factory.offStopFailed'), w.message),
    level: 'error',
    persist: true,
    ...(stopAll ? {
      action: {
        label: t('settings.factory.offStopRetry'),
        onClick: () => {
          void stopAll().then(
            (r) => sink.pushToast({ message: stopAllSummary(r, t), level: r.ok ? 'info' : 'error' }),
            (err: unknown) => sink.pushToast({ message: `${t('botsPage.stop.failed')} ${err instanceof Error ? err.message : String(err)}`, level: 'error' }),
          );
        },
      },
    } : {}),
  });
}
