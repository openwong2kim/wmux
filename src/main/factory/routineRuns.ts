// ─── A routine run with a conversation of its own, and what it started ────
import type { BotProfile } from '../../shared/bot';
import { taskSignedIn } from '../../shared/ledger';
import type { RoutineRun, WakeItem } from '../../shared/wake';
import { getTaskLedger } from '../deck/taskLedgerHost';
import type { RoomWriter } from './roomWriter';
import { getRoutineStore } from './routines';
import type { RunTask } from './wakePrompt';

/** Tasks one run starts at most, its results' own included: each result can
 *  start more, so a run would else go on without end. */
export const RUN_TASKS_MAX = 10;

/** What a routine run started, as a wake of it is told:
 *  a signed-in task's report stays with the wake that brings it. `tainted`:
 *  its words may be outside text. */
export function tasksOfRun(botId: string, run: RoutineRun): RunTask[] {
  const rows = getTaskLedger().list({}).filter((e) => e.dispatch?.origin.kind === 'bot' && e.dispatch.origin.botId === botId
    && e.dispatch.routineRun?.routineId === run.routineId && e.dispatch.routineRun.wakeId === run.wakeId);
  return rows.map((e) => ({
    taskId: e.id, title: e.title, status: e.status,
    ...(e.summary && !taskSignedIn(e) ? { summary: e.summary } : {}),
    ...(e.dispatch?.origin.tainted !== false && !taskSignedIn(e) ? { tainted: true as const } : {}),
    ...(e.dispatch?.readFolders ? { readFolders: e.dispatch.readFolders } : {}),
    ...(e.dispatch?.routineRun?.notes ? { notes: e.dispatch.routineRun.notes } : {}),
  }));
}

/** The routine was paused, or it is gone. Not said before the store is read. */
export function routineStopped(routineId: string): boolean {
  const store = getRoutineStore();
  if (!store) return false;
  const r = store.get(routineId);
  return !r || r.state === 'paused';
}

/** Why wake `wakeId` of a run starts `n` more tasks not at all, or null.
 *  `starting`: the bot's workers being started now, which have no row yet. */
export function routineRunRefusal(botId: string, run: RoutineRun, wakeId: string, n: number, starting: number): string | null {
  if (run.wakeId !== wakeId && routineStopped(run.routineId)) return 'the routine this work belongs to was paused or removed, so nothing more is started for it. Tell the owner what is left';
  const started = tasksOfRun(botId, run).length + starting;
  return started + n > RUN_TASKS_MAX ? `one run of a routine starts at most ${RUN_TASKS_MAX} workers, and this one has started ${started}. Tell the owner what is left` : null;
}

/** Tell the owner, once per wake, that workers which waited for a slot were not started. */
export function noteRoutineStopped(writer: Pick<RoomWriter, 'post'> | null, profile: Pick<BotProfile, 'id' | 'name' | 'workspaceId'>, item: Pick<WakeItem, 'id' | 'threadId'>): void {
  writer?.post({
    workspaceId: profile.workspaceId,
    ...(item.threadId ? { threadId: item.threadId } : {}),
    kind: 'status', actor: { kind: 'system' },
    title: `${profile.name} did not start the workers that were waiting for a free slot: their routine was paused or removed.`,
    notice: { code: 'routine.workersDropped', args: { bot: profile.name } },
    refs: { botId: profile.id },
    clientPostId: `routine-stopped:${item.id}`,
  });
}
