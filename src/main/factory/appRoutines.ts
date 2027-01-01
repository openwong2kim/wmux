// ─── A routine that reads apps: main brings the report by itself ───────────
//
// "Each morning at 7: my calendar and what mail needs me." When its time
// comes, connectors/appReader.ts answers the routine's saved text from the
// apps it names (one vendor), in the same closed call as a question in the
// chat. The bot is not woken: no wake, no fact, no prompt holds a word of it.
// The report is one card of wmux in the bot's 1:1 with the owner, marked as an
// app's answer is (appAnswerCard.ts), so a follow-up can build on it.
//
// Nobody is there when it runs. A report that did not come is said once, until
// one came again; what may pass by itself (offline, a usage limit) is tried a
// few times first. An interval routine writes only when there is something; a
// daily or one-time one always says something, since silence looks like a
// failure.

import { randomUUID } from 'node:crypto';
import type { BotProfile } from '../../shared/bot';
import { botEngineGatesTools } from '../../shared/bot';
import type { Connector } from '../../shared/botConnector';
import { APP_ROUTINE_FAILED, type BotRoutine } from '../../shared/botRoutine';
import { CONNECTOR_SERVICES, type ConnectorService } from '../../shared/connectorServices';
import { dmThreadId } from '../../shared/room';
import type { AppReadCode, AppReader } from '../connectors/appReader';
import { appAnswerMarks } from './appAnswerCard';
import { APP_WHY, appConnection } from './appAsks';
import type { RoomWriter } from './roomWriter';
import { inQuietHours, parseRoutineApps, type AppRoutineRunner, type AppRunEnd, type RoutineStore } from './routines';

const MIN = 60_000;
/** The waits before each further try, by why there was no answer. */
const AGAIN: Partial<Record<Why, readonly number[]>> = {
  unavailable: [5 * MIN, 15 * MIN, 40 * MIN],
  // The caps are of the last hour and the last day: a turn may come free.
  budget: [5 * MIN, 15 * MIN, 40 * MIN],
  no_claude: [5 * MIN, 15 * MIN, 40 * MIN],
  // These cost something each time.
  timeout: [15 * MIN],
  no_answer: [15 * MIN],
};
/** While something else of the bot is being looked up. */
const WAIT_MS = MIN;
/** A report this late says which time it is for. */
const LATE_MS = 10 * MIN;

export interface AppRoutineDeps {
  store: () => Pick<RoutineStore, 'get' | 'appRunEnded'> | null;
  writer: () => Pick<RoomWriter, 'append' | 'post'> | null;
  reader: () => Pick<AppReader, 'read' | 'stop' | 'isReading'> | null;
  bot: (botId: string) => Pick<BotProfile, 'enabled' | 'engine' | 'workspaceId'> | null;
  connectors: (botId: string) => readonly Connector[];
  works: (connectorId: string) => boolean;
  /** The bot has a turn left in its budget; `take` uses one. */
  turn: (botId: string, take: boolean) => boolean;
  cost: (botId: string, usd: number) => void;
  services?: readonly ConnectorService[];
  platform?: NodeJS.Platform;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface Job { botId: string; dueAt: number; manual: boolean; tries: number; timer?: unknown; reading?: true }
type Why = AppReadCode | 'budget';
interface Lost { id: string; name: string; code: AppReadCode }

export class AppRoutines implements AppRoutineRunner {
  private readonly jobs = new Map<string, Job>();

  constructor(private readonly deps: AppRoutineDeps) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private service(id: string | undefined): ConnectorService | undefined {
    return (this.deps.services ?? CONNECTOR_SERVICES).find((s) => s.id === id);
  }

  /** Why the bot cannot have a routine with these apps, or null. */
  problem(botId: string, apps: readonly string[]): string | null {
    if ((this.deps.platform ?? process.platform) === 'win32') return 'apps are not read on Windows yet: say so to the owner';
    if (!botEngineGatesTools(this.deps.bot(botId)?.engine)) return 'a routine that reads apps is for bots on Claude';
    for (const id of apps) {
      const s = this.service(id);
      const c = s && appConnection(this.deps.connectors(botId), s, this.deps.works);
      if (!s || !c) return `you do not have ${s?.name ?? id}: ask for it with login_request, service "app", app "${id}"`;
      if (!this.deps.works(c.id)) return `the sign-in to ${s.name} is over: tell the owner to sign in again on the Connectors page`;
    }
    return null;
  }

  isRunning(routineId: string): boolean { return this.jobs.has(routineId); }
  isReading(routineId: string): boolean { return this.jobs.get(routineId)?.reading === true; }

  run(r: BotRoutine, dueAt: number, manual: boolean): boolean {
    const had = this.jobs.get(r.id);
    // The slot before this one is still being read: that is this one's report.
    if (had?.reading) return !manual;
    if (had) this.clear(had);
    // An hourly slot comes before the last wait of the one before is over: its
    // tries go on, else nobody would ever be told.
    this.jobs.set(r.id, { botId: r.botId, dueAt, manual, tries: had && !manual ? had.tries : 0 });
    // After the caller has written what it changes.
    this.after(r.id, 0);
    return true;
  }

  stop(routineId: string): boolean {
    const job = this.jobs.get(routineId);
    if (!job) return false;
    this.clear(job);
    this.jobs.delete(routineId);
    if (job.reading) this.deps.reader()?.stop(job.botId, 'routine');
    return true;
  }

  /** wmux ends: what is open stays open in the store, for the next start. */
  dispose(): void {
    for (const job of this.jobs.values()) this.clear(job);
    this.jobs.clear();
  }

  private clear(job: Job): void {
    if (job.timer !== undefined) (this.deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout)))(job.timer);
    delete job.timer;
  }

  private after(routineId: string, ms: number): void {
    const job = this.jobs.get(routineId);
    if (!job) return;
    const setTimer = this.deps.setTimer ?? ((fn: () => void, wait: number) => { const t = setTimeout(fn, wait); t.unref?.(); return t; });
    job.timer = setTimer(() => {
      delete job.timer;
      void this.attempt(routineId, job).catch((err) => {
        console.warn(`[factory] routine ${routineId}: ${err instanceof Error ? err.message : 'failed'}`);
        this.failed(routineId, job, 'unavailable');
      });
    }, ms);
  }

  private async attempt(routineId: string, job: Job): Promise<void> {
    const current = (): boolean => this.jobs.get(routineId) === job;
    if (!current()) return;
    const r = this.deps.store()?.get(routineId);
    const reader = this.deps.reader();
    const profile = this.deps.bot(job.botId);
    if (!r?.apps || !profile?.enabled) { this.end(routineId, job, 'stopped'); return; }
    // The owner's question goes first, and one report at a time.
    if (!reader || !this.deps.writer() || reader.isReading(job.botId) || reader.isReading(job.botId, true)) { this.after(routineId, WAIT_MS); return; }
    // A wait may have ended in the quiet hours, or wmux have started in them.
    if (r.quietHours && r.schedule.kind === 'interval' && !job.manual && inQuietHours(r.quietHours, this.now())) { this.end(routineId, job, 'stopped'); return; }
    // The bot's engine, or the file, may have been changed since it was set.
    if ((this.deps.platform ?? process.platform) === 'win32' || !botEngineGatesTools(profile.engine) || typeof parseRoutineApps(r.apps, this.deps.services) === 'string') { this.failed(routineId, job, 'no_app', r.apps[0]); return; }
    if (!this.deps.turn(job.botId, false)) { this.again(routineId, job, 'budget', r.apps[0]); return; }
    const connectors = this.deps.connectors(job.botId);
    const apps = r.apps.flatMap((id) => {
      const s = this.service(id);
      const c = s && appConnection(connectors, s, this.deps.works);
      return s && c ? [{ id, name: s.name, connectorId: c.id }] : [];
    });
    if (apps.length === 0) { this.failed(routineId, job, 'no_app', r.apps[0]); return; }
    // Taken from the bot, or its connection is switched off for a while.
    const away: Lost[] = r.apps.filter((id) => !apps.some((a) => a.id === id)).map((id) => ({ id, name: this.service(id)?.name ?? id, code: 'no_app' }));
    job.reading = true;
    const out = await reader.read({ botId: job.botId, apps, question: r.prompt, routine: { quiet: r.schedule.kind === 'interval' && !job.manual, ...(r.schedule.kind === 'monthly' && (this.now() - job.dueAt > LATE_MS || new Date(this.now()).getDate() !== new Date(job.dueAt).getDate()) ? { due: job.dueAt } : {}) } });
    delete job.reading;
    // Used up also when it was stopped or brought nothing.
    if (out.costUsd !== undefined && this.deps.bot(job.botId)) {
      this.deps.cost(job.botId, out.costUsd);
      this.deps.turn(job.botId, true);
    }
    if (!current()) return;
    const at = apps.find((a) => !out.ok && a.name === out.app) ?? apps[0];
    if (!out.ok) {
      if (out.code === 'stopped') { this.end(routineId, job, 'stopped'); return; }
      this.again(routineId, job, out.code, at.id);
      return;
    }
    const lost: Lost[] = [...away, ...(out.missing ?? []).map((m) => ({ ...m, id: apps.find((a) => a.name === m.name)?.id ?? apps[0].id }))];
    if (out.nothing) {
      // Nothing in the others is not "nothing": said once, as a failure is.
      if (lost.length > 0) this.failed(routineId, job, lost[0].code, lost[0].id);
      else this.end(routineId, job, 'nothing');
      return;
    }
    const writer = this.deps.writer();
    const read = apps.filter((a) => !lost.some((m) => m.name === a.name));
    const names = read.map((a) => a.name).join(', ');
    const base = { workspaceId: r.workspaceId, threadId: dmThreadId(job.botId), actor: { kind: 'system' as const } };
    // The lines beside a report are marked as it is: they too say that one came.
    const marks = appAnswerMarks(job.botId, randomUUID());
    for (const m of lost) {
      writer?.append({ ...base, kind: 'fact', marks, refs: { appId: m.id, botId: job.botId, routineId }, title: `No answer from ${m.name}: ${APP_WHY[m.code]}`, notice: { code: 'app.notAnswered', args: { app: m.name, why: m.code } } });
    }
    const late = this.now() - job.dueAt > LATE_MS;
    const when = slotText(job.dueAt, this.now());
    const posted = writer?.post({
      ...base, kind: 'report', refs: { appId: read[0].id, botId: job.botId, routineId }, body: out.text,
      title: late ? `${r.title} · for ${when} · from ${names}` : `${r.title} · from ${names}`,
      notice: late ? { code: 'app.reportLate', args: { routine: r.title, app: names, when } } : { code: 'app.report', args: { routine: r.title, app: names } },
      marks, clientPostId: `app-report:${routineId}:${job.dueAt}`,
      // In the bot's Files list (botFilesList.ts).
      routineRun: { routineId, wakeId: `app:${routineId}:${job.dueAt}`, title: r.title },
    });
    if (!posted?.ok) { this.failed(routineId, job, 'unavailable', at.id); return; }
    if (out.cut) writer?.append({ ...base, kind: 'fact', marks, refs: { appId: read[0].id, botId: job.botId, routineId }, title: `Not everything from ${names} fitted; ask for less at once for the rest`, notice: { code: 'app.cut', args: { app: names } } });
    this.end(routineId, job, lost.length > 0 ? 'part' : 'report');
  }

  /** Try again later when that may help, else say so. */
  private again(routineId: string, job: Job, why: Why, appId?: string): void {
    const wait = job.manual ? undefined : AGAIN[why]?.[job.tries];
    if (wait === undefined) { this.failed(routineId, job, why, appId); return; }
    job.tries++;
    this.after(routineId, wait);
  }

  private end(routineId: string, job: Job, how: AppRunEnd): boolean {
    if (this.jobs.get(routineId) === job) this.jobs.delete(routineId);
    return this.deps.store()?.appRunEnded(routineId, how) ?? false;
  }

  private failed(routineId: string, job: Job, why: Why, appId?: string): void {
    if (this.jobs.get(routineId) !== job) return;
    const r = this.deps.store()?.get(routineId);
    const tell = this.end(routineId, job, 'failed');
    // Who pressed Run is always answered.
    if (!r || !(tell || job.manual)) return;
    const app = this.service(appId)?.name ?? appId ?? 'the app';
    this.deps.writer()?.append({
      workspaceId: r.workspaceId, threadId: dmThreadId(job.botId), kind: 'routine', actor: { kind: 'system' },
      refs: { routineId, botId: job.botId, ...(appId ? { appId } : {}) },
      title: `No report: ${r.title}`, body: `No answer from ${app}: ${APP_WHY[why]}`,
      notice: { code: APP_ROUTINE_FAILED, args: { routine: r.title, app, why } },
    });
  }
}

/** "07:00", or "12-24 07:00" for another day. Pure. */
export function slotText(at: number, now: number): string {
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString() ? time : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

let current: AppRoutines | null = null;
export function getAppRoutines(): AppRoutines | null { return current; }
export function setAppRoutines(next: AppRoutines | null): void { current = next; }
