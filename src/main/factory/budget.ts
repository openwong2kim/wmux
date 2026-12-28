// ─── Bot budgets — sliding windows over a bot's own usage ──────────────────
//
// A bot's budget (shared/bot.ts BotBudget) caps turns per day (and per hour
// when the bot has an hourly cap: absent, or a stored 0, is none), workers
// running at once and worker-hours per day. Usage is recorded here as
// timestamps (a turn start, a worker's start and end) and persisted with the
// bot (botStore, `bots.json` `usage`); every check reads the windows that end
// now, so a refusal clears by itself as the window slides. All functions are
// pure over the usage record they are given.
//
// A refusal is never retried in a loop: the runtime parks the bot, emits a
// `bot.budget_exhausted` hook, and keeps the wake queued until the window
// allows a turn again (`nextTurnAllowedAt`), a profile edit raises the cap,
// or the owner resumes the bot.

import type { BotBudget } from '../../shared/bot';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

export interface BotWorkerUsage {
  taskId: string;
  startedAt: number;
  /** Absent while the worker runs. */
  endedAt?: number;
}

export interface BotUsage {
  /** Turn start times inside the last day. */
  turns: number[];
  /** Workers that ran inside the last day, plus every one still running. */
  workers: BotWorkerUsage[];
  /** The engine's cost estimate (USD at API prices) of each turn inside the
   *  last day, and of every turn ever. Absent until a turn reports one. */
  cost?: { day: { at: number; usd: number }[]; total: number };
  /** Times of its own web searches inside the last day (botWeb.ts). */
  searches?: number[];
  /** Times it read a web page (web_read) inside the last day. */
  pages?: number[];
  /** For the Activity list, kept past the day (botActivity.ts). */
  sent?: BotSentRecord;
}

/** What a bot could send out by itself, of which no other record is kept. */
export interface BotSentRecord {
  /** Since when this is kept for the bot; absent: not yet. */
  from?: number;
  /** When it last searched or read the web itself, */
  web?: number;
  /** each time it did, since `from`: the times alone, no words and no
   *  addresses, */
  webUses?: { from: number; searches: number[]; pages: number[] };
  /** ran on an engine with tools of its own, */
  ownTools?: number;
  /** and had a pane of the owner's to write to. */
  panes?: number;
  /** Its workers' tasks, each when a worker of it last started or stopped. */
  workers?: Array<{ taskId: string; at: number }>;
  /** The repository it has, since when; of before this was kept: since then. */
  repo?: { repo: string; from: number };
  /** Repositories it had before, each from when until when. */
  repos?: Array<{ repo: string; from: number; until: number }>;
  /** The pull requests its tasks opened, as main saw them. */
  prs?: Array<{ taskId: string; number: number; repo: string; at: number }>;
  /** Of these three, some up to then are missing. */
  lostUpTo?: number;
}

export const SENT_KEEP_MS = 31 * DAY_MS;
const SENT_LIST_MAX = 500;

/** The record with its lists at their most, saying up to when that cost it
 *  something. */
export function cappedSent(sent: BotSentRecord): BotSentRecord {
  const out = { ...sent };
  const cap = <T>(list: T[] | undefined, at: (x: T) => number): T[] | undefined => {
    if (!list || list.length <= SENT_LIST_MAX) return list;
    out.lostUpTo = Math.max(out.lostUpTo ?? 0, ...list.slice(0, -SENT_LIST_MAX).map(at));
    return list.slice(-SENT_LIST_MAX);
  };
  const workers = cap(sent.workers, (w) => w.at);
  const repos = cap(sent.repos, (r) => r.until);
  const prs = cap(sent.prs, (p) => p.at);
  return { ...out, ...(workers && { workers }), ...(repos && { repos }), ...(prs && { prs }) };
}

/** Change a bot's record of what it could send. */
export function noteSent(usage: BotUsage, change: Partial<Pick<BotSentRecord, 'from' | 'ownTools' | 'panes'>>): void {
  usage.sent = { ...usage.sent, ...change };
}

/** A worker of the task runs, or did until now: also one resumed long after
 *  its task's fact was written. */
function noteWorkerSent(usage: BotUsage, taskId: string, now: number): void {
  const kept = (usage.sent?.workers ?? []).filter((w) => w.taskId !== taskId && w.at > now - SENT_KEEP_MS);
  usage.sent = cappedSent({ ...usage.sent, workers: [...kept, { taskId, at: now }] });
}

/** A search or an opened page of the bot's own, by its time. */
function noteWeb(usage: BotUsage, what: 'searches' | 'pages', now: number): void {
  const had = usage.sent?.webUses ?? { from: now, searches: [], pages: [] };
  const kept = (times: number[]): number[] => times.filter((t) => t > now - SENT_KEEP_MS);
  const uses = { from: had.from, searches: kept(had.searches), pages: kept(had.pages) };
  uses[what].push(now);
  usage.sent = { ...usage.sent, web: now, webUses: uses };
}

function sanitizeSent(raw: unknown): BotSentRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: BotSentRecord = {};
  // What is not one of its entries says that one is missing, not of when.
  const entries = (v: unknown, ok: (x: Record<string, unknown>) => boolean): Record<string, unknown>[] => {
    const all: unknown[] = v === undefined ? [] : Array.isArray(v) ? v : [null];
    const good = all.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && ok(x as Record<string, unknown>));
    if (good.length < all.length) out.lostUpTo = Date.now();
    return good;
  };
  for (const k of ['from', 'web', 'ownTools', 'panes', 'lostUpTo'] as const) if (Number.isSafeInteger(r[k])) out[k] = r[k] as number;
  const repos = entries(r.repos, (x) => typeof x.repo === 'string' && Number.isSafeInteger(x.from) && Number.isSafeInteger(x.until)).map((x) => ({ repo: x.repo as string, from: x.from as number, until: x.until as number }));
  const [repo] = entries(r.repo === undefined ? undefined : [r.repo], (x) => typeof x.repo === 'string' && Number.isSafeInteger(x.from));
  if (repo) out.repo = { repo: repo.repo as string, from: repo.from as number };
  const prs = entries(r.prs, (x) => typeof x.taskId === 'string' && typeof x.repo === 'string' && Number.isSafeInteger(x.number) && Number.isSafeInteger(x.at))
    .map((x) => ({ taskId: x.taskId as string, number: x.number as number, repo: x.repo as string, at: x.at as number }));
  const workers = entries(r.workers, (x) => typeof x.taskId === 'string' && Number.isSafeInteger(x.at)).map((x) => ({ taskId: x.taskId as string, at: x.at as number }));
  if (workers.length > 0) out.workers = workers;
  const uses = r.webUses as Record<string, unknown> | null | undefined;
  if (uses && typeof uses === 'object' && Number.isSafeInteger(uses.from)) {
    // As many as a day's limit lets a bot make while they are kept.
    const times = (v: unknown, perDay: number): number[] => (Array.isArray(v) ? v.filter((t): t is number => Number.isSafeInteger(t)).slice(-perDay * 32) : []);
    // One that cannot be read says that some are missing: whole from now on.
    const whole = [uses.searches, uses.pages].every((v) => Array.isArray(v) && v.every((t) => Number.isSafeInteger(t)));
    out.webUses = { from: whole ? uses.from as number : Date.now(), searches: times(uses.searches, BOT_SEARCHES_PER_DAY), pages: times(uses.pages, BOT_PAGES_PER_DAY) };
  }
  if (repos.length > 0) out.repos = repos;
  if (prs.length > 0) out.prs = prs;
  return Object.keys(out).length > 0 ? cappedSent(out) : undefined;
}

/** Web searches a bot may make in any 24 hours. */
export const BOT_SEARCHES_PER_DAY = 100;
/** Web pages a bot may read in any 24 hours. */
export const BOT_PAGES_PER_DAY = 100;

export type BudgetRefusalReason = 'turns_hour' | 'turns_day' | 'concurrent_workers' | 'worker_hours_day';

export type BudgetCheck<R extends BudgetRefusalReason = BudgetRefusalReason> = { ok: true } | { ok: false; reason: R };

export function emptyUsage(): BotUsage {
  return { turns: [], workers: [] };
}

/** Drop what no window can see any more. Mutates and returns `usage`. */
export function pruneUsage(usage: BotUsage, now: number): BotUsage {
  usage.turns = usage.turns.filter((t) => t > now - DAY_MS && t <= now);
  usage.workers = usage.workers.filter((w) => w.endedAt === undefined || w.endedAt > now - DAY_MS);
  if (usage.cost) usage.cost.day = usage.cost.day.filter((c) => c.at > now - DAY_MS && c.at <= now);
  for (const k of ['searches', 'pages'] as const) {
    const times = usage[k];
    if (times) usage[k] = times.filter((t) => t > now - DAY_MS && t <= now);
  }
  return usage;
}

/** Take one of the day's web searches (`peek`: only ask whether one is left),
 *  or false when they are used up. Mutates `usage`. */
export function takeSearch(usage: BotUsage, now: number, peek = false): boolean {
  pruneUsage(usage, now);
  const day = usage.searches ?? [];
  if (day.length >= BOT_SEARCHES_PER_DAY) return false;
  if (!peek) {
    usage.searches = [...day, now];
    noteWeb(usage, 'searches', now);
  }
  return true;
}

/** Take one of the day's web pages (`peek`: only ask whether one is left), or
 *  false when they are used up. Mutates `usage`. */
export function takePage(usage: BotUsage, now: number, peek = false): boolean {
  pruneUsage(usage, now);
  const day = usage.pages ?? [];
  if (day.length >= BOT_PAGES_PER_DAY) return false;
  if (!peek) {
    usage.pages = [...day, now];
    noteWeb(usage, 'pages', now);
  }
  return true;
}

/** Add one turn's cost estimate. Ignores a value that is not a finite,
 *  non-negative number. */
export function recordCost(usage: BotUsage, usd: number, now: number): void {
  if (!Number.isFinite(usd) || usd < 0) return;
  pruneUsage(usage, now);
  const cost = usage.cost ?? { day: [], total: 0 };
  cost.day.push({ at: now, usd });
  cost.total += usd;
  usage.cost = cost;
}

/** The cost estimate of the turns in the last day (USD). */
export function costUsdDay(usage: BotUsage, now: number): number {
  return (usage.cost?.day ?? []).filter((c) => c.at > now - DAY_MS && c.at <= now).reduce((sum, c) => sum + c.usd, 0);
}

function turnsSince(usage: BotUsage, since: number, now: number): number {
  return usage.turns.filter((t) => t > since && t <= now).length;
}

/** Worker time inside the last day, in hours (a running worker counts up to now). */
export function workerHoursDay(usage: BotUsage, now: number): number {
  const from = now - DAY_MS;
  let ms = 0;
  for (const w of usage.workers) {
    const start = Math.max(w.startedAt, from);
    const end = Math.min(w.endedAt ?? now, now);
    if (end > start) ms += end - start;
  }
  return ms / HOUR_MS;
}

export function runningWorkers(usage: BotUsage): number {
  return usage.workers.filter((w) => w.endedAt === undefined).length;
}

/** The bot's hourly turn cap, or null when it has none (absent, or a stored
 *  0, which the contract never writes). */
export function hourlyCap(budget: BotBudget): number | null {
  const cap = budget.maxTurnsPerHour;
  return typeof cap === 'number' && cap > 0 ? cap : null;
}

/** Turns the bot started inside the last day (the profile's "used today"). */
export function turnsUsedDay(usage: BotUsage, now: number): number {
  return turnsSince(usage, now - DAY_MS, now);
}

/** Turns the bot started inside the last hour. */
export function turnsUsedHour(usage: BotUsage, now: number): number {
  return turnsSince(usage, now - HOUR_MS, now);
}

/** The earliest time the bot's worker time in the last day drops below its
 *  cap again, counting its running workers as if they stopped now (a worker
 *  still running pushes the real time later): `now` when it is below the cap
 *  now, Infinity when the cap is 0. */
export function workerTimeAllowedAt(budget: BotBudget, usage: BotUsage, now: number): number {
  const max = budget.maxWorkerHoursPerDay;
  if (workerHoursDay(usage, now) < max) return now;
  if (max <= 0) return Infinity;
  // Worker time in the window ending at t, no worker time after now: it only
  // falls as t moves on, so a binary search finds the first t below the cap.
  const used = (t: number): number => {
    let ms = 0;
    for (const w of usage.workers) {
      const start = Math.max(w.startedAt, t - DAY_MS);
      const end = Math.min(w.endedAt ?? now, now);
      if (end > start) ms += end - start;
    }
    return ms / HOUR_MS;
  };
  let lo = now;
  let hi = now + DAY_MS;
  while (hi - lo > 1_000) {
    const mid = Math.floor((lo + hi) / 2);
    if (used(mid) < max) hi = mid;
    else lo = mid;
  }
  return hi;
}

export interface BudgetLeft {
  /** null: no hourly cap. */
  turnsHour: number | null;
  turnsDay: number;
  workerHoursDay: number;
}

export function budgetLeft(budget: BotBudget, usage: BotUsage, now: number): BudgetLeft {
  const perHour = hourlyCap(budget);
  return {
    turnsHour: perHour === null ? null : Math.max(0, perHour - turnsSince(usage, now - HOUR_MS, now)),
    turnsDay: Math.max(0, budget.maxTurnsPerDay - turnsSince(usage, now - DAY_MS, now)),
    workerHoursDay: Math.max(0, budget.maxWorkerHoursPerDay - workerHoursDay(usage, now)),
  };
}

/** May the bot start one more turn now? */
export function checkTurn(budget: BotBudget, usage: BotUsage, now: number): BudgetCheck<'turns_hour' | 'turns_day'> {
  const perHour = hourlyCap(budget);
  if (perHour !== null && turnsSince(usage, now - HOUR_MS, now) >= perHour) return { ok: false, reason: 'turns_hour' };
  if (turnsSince(usage, now - DAY_MS, now) >= budget.maxTurnsPerDay) return { ok: false, reason: 'turns_day' };
  return { ok: true };
}

/** May the bot start `count` more workers now? `running` is the number of its
 *  workers still running (the caller's authoritative count, e.g. open ledger
 *  rows); usage supplies the worker-hours. */
export function checkWorkers(budget: BotBudget, usage: BotUsage, running: number, count: number, now: number): BudgetCheck {
  if (running + count > budget.maxConcurrentWorkers) return { ok: false, reason: 'concurrent_workers' };
  if (workerHoursDay(usage, now) >= budget.maxWorkerHoursPerDay) return { ok: false, reason: 'worker_hours_day' };
  return { ok: true };
}

/** A fan-out every worker slot of which is in use: the bot's own
 *  (`scope` bot) or the factory's, counted over every bot (`scope` factory).
 *  Not a budget limit: a slot frees when a worker ends. */
export interface WorkerSlotsFull {
  /** bot: the bot's own slots; factory: every bot's; wmux: every live
   *  fan-out task across wmux, the owner's included (fanoutGuards liveTaskCap, when set). */
  scope: 'bot' | 'factory' | 'wmux';
  running: number;
  limit: number;
}

/** Whether `count` more workers fit the bot's worker slots and the
 *  factory's now: null when they do, else the cap that is full (the
 *  factory's first). `running`/`factoryRunning`: the open workers as the
 *  fan-out counts them (openBotWorkers.ts). Pure. */
export function workerSlotsFull(
  budget: Pick<BotBudget, 'maxConcurrentWorkers'>,
  running: number,
  factoryRunning: number,
  count: number,
  factoryLimit: number,
  wmux?: { live: number; limit: number },
): WorkerSlotsFull | null {
  if (factoryRunning + count > factoryLimit) return { scope: 'factory', running: factoryRunning, limit: factoryLimit };
  // The wmux-wide live cap counts the owner's fan-outs too: the same wait
  // for a slot, freed when any live task ends.
  if (wmux && wmux.live + count > wmux.limit) return { scope: 'wmux', running: wmux.live, limit: wmux.limit };
  if (running + count > budget.maxConcurrentWorkers) return { scope: 'bot', running, limit: budget.maxConcurrentWorkers };
  return null;
}

/** May the bot's workers run more worker time today? Pure. */
export function checkWorkerHours(budget: BotBudget, usage: BotUsage, now: number): BudgetCheck<'worker_hours_day'> {
  return workerHoursDay(usage, now) >= budget.maxWorkerHoursPerDay ? { ok: false, reason: 'worker_hours_day' } : { ok: true };
}

/** The earliest time `checkTurn` allows a turn again if no other turn starts
 *  meanwhile: `now` when it allows one now, Infinity when a cap is 0. */
export function nextTurnAllowedAt(budget: BotBudget, usage: BotUsage, now: number): number {
  const turns = usage.turns.filter((t) => t <= now).sort((a, b) => a - b);
  // A window allows a turn once fewer than `max` of its turns are left in it:
  // when the (n - max + 1)-th newest one leaves.
  const freeAt = (span: number, max: number): number => {
    const inWindow = turns.filter((t) => t > now - span);
    if (inWindow.length < max) return now;
    if (max <= 0) return Infinity;
    return inWindow[inWindow.length - max] + span;
  };
  const perHour = hourlyCap(budget);
  return Math.max(perHour === null ? now : freeAt(HOUR_MS, perHour), freeAt(DAY_MS, budget.maxTurnsPerDay));
}

export function recordTurn(usage: BotUsage, now: number): void {
  pruneUsage(usage, now);
  usage.turns.push(now);
}

/** Give back the turn recorded at `at` (a turn that never reached the model:
 *  the network failed). Returns false when none was recorded then. */
export function unrecordTurn(usage: BotUsage, at: number): boolean {
  const i = usage.turns.lastIndexOf(at);
  if (i < 0) return false;
  usage.turns.splice(i, 1);
  return true;
}

/** A task's worker starts once: a second start of the same task records
 *  nothing. `resumed`: the task's stopped worker runs again, a new interval
 *  (unless one is still open). */
export function recordWorkerStart(usage: BotUsage, taskId: string, now: number, opts: { resumed?: boolean } = {}): void {
  pruneUsage(usage, now);
  const mine = usage.workers.filter((w) => w.taskId === taskId);
  if (opts.resumed ? mine.some((w) => w.endedAt === undefined) : mine.length > 0) return;
  usage.workers.push({ taskId, startedAt: now });
  noteWorkerSent(usage, taskId, now);
}

/** Returns false when the worker was not running. An end that comes before
 *  any start of the task is kept as an empty interval, so a start recorded
 *  after it does not open one that never ends. */
export function recordWorkerEnd(usage: BotUsage, taskId: string, now: number): boolean {
  const w = usage.workers.find((x) => x.taskId === taskId && x.endedAt === undefined);
  if (!w) {
    if (!usage.workers.some((x) => x.taskId === taskId)) {
      usage.workers.push({ taskId, startedAt: now, endedAt: now });
      noteWorkerSent(usage, taskId, now);
    }
    return false;
  }
  w.endedAt = Math.max(now, w.startedAt);
  noteWorkerSent(usage, taskId, w.endedAt);
  return true;
}

/** A reclaimed worker's state change (workerReclaim.ts), on its bot's
 *  worker time: a resume opens a new run, and a confirmed stop ends the open
 *  one, a first run paused for its report or left idle too. A stop still
 *  under way (`stopping`, which the reclaim records before it signals, and
 *  which goes back to `resumed` when nothing was stopped) keeps counting.
 *  Worker time counts only while a worker runs. */
export function recordWorkerStateChange(usage: BotUsage, taskId: string, _from: string | null, to: string, now: number): void {
  if (to === 'resumed') recordWorkerStart(usage, taskId, now, { resumed: true });
  else if (to === 'stopped') recordWorkerEnd(usage, taskId, now);
}

const TASK_ID_MAX = 200;
const USAGE_TURNS_MAX = 2_000;
const USAGE_WORKERS_MAX = 500;

/** Validate a usage record read from disk; malformed entries are dropped. */
export function sanitizeUsage(raw: unknown): BotUsage {
  const out = emptyUsage();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  if (Array.isArray(r.turns)) {
    out.turns = r.turns.filter((t): t is number => Number.isSafeInteger(t) && (t as number) > 0).slice(-USAGE_TURNS_MAX);
  }
  if (Array.isArray(r.workers)) {
    for (const w of r.workers.slice(-USAGE_WORKERS_MAX)) {
      if (!w || typeof w !== 'object') continue;
      const x = w as Record<string, unknown>;
      if (typeof x.taskId !== 'string' || x.taskId.length === 0 || x.taskId.length > TASK_ID_MAX) continue;
      if (!Number.isSafeInteger(x.startedAt)) continue;
      if (x.endedAt !== undefined && !Number.isSafeInteger(x.endedAt)) continue;
      out.workers.push({
        taskId: x.taskId,
        startedAt: x.startedAt as number,
        ...(x.endedAt !== undefined ? { endedAt: x.endedAt as number } : {}),
      });
    }
  }
  const sent = sanitizeSent(r.sent);
  if (sent) out.sent = sent;
  const cost = r.cost as Record<string, unknown> | null | undefined;
  if (cost && typeof cost === 'object' && !Array.isArray(cost) && isUsd(cost.total)) {
    const day: { at: number; usd: number }[] = [];
    for (const c of Array.isArray(cost.day) ? cost.day.slice(-USAGE_TURNS_MAX) : []) {
      const x = c as Record<string, unknown> | null;
      if (x && typeof x === 'object' && Number.isSafeInteger(x.at) && (x.at as number) > 0 && isUsd(x.usd)) day.push({ at: x.at as number, usd: x.usd as number });
    }
    out.cost = { day, total: cost.total as number };
  }
  if (Array.isArray(r.pages)) out.pages = r.pages.filter((t): t is number => Number.isSafeInteger(t) && (t as number) > 0).slice(-BOT_PAGES_PER_DAY);
  if (Array.isArray(r.searches)) out.searches = r.searches.filter((t): t is number => Number.isSafeInteger(t) && (t as number) > 0).slice(-BOT_SEARCHES_PER_DAY);
  return out;
}

function isUsd(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}
