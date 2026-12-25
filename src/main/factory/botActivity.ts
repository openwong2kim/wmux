// ─── What a bot did: gathered from the records wmux keeps (main) ───────────
//
// shared/botActivity.ts. Nothing is stored for it. Every source says whether
// it goes back the whole 30 days; one that does not, or could not be read,
// is named in the notes and never read as "nothing happened".
//
// Rows are built field by field: a fact's payload, an approval or a log's
// line is never handed on whole.
import { BOT_ACTIVITY_DAYS, BOT_ACTIVITY_MAX, type BotActivityList, type BotActivityNotes, type BotActivityRow } from '../../shared/botActivity';
import { withoutHiddenText } from '../../shared/botTextScan';
import type { ActAction } from '../../shared/botApproval';
import type { BotProfile } from '../../shared/bot';
import type { Fact } from '../../shared/facts';
import { guestSeesCard, type GuestBotView } from '../../shared/guestBots';
import { TASK_REACH, taskReach, type LedgerEntry, type TaskReach } from '../../shared/ledger';
import { redactSecrets } from '../../shared/redactSecrets';
import { normalizeRepoKey } from '../../shared/repoKey';
import { parseThreadId, type RoomCard } from '../../shared/room';
import type { MergeEffect } from '../../shared/moaDecision';
import type { ApprovalView } from './approvals';
import type { BotFileRecord } from './botFileRecords';
import { roomFileMediaType } from './roomFiles';
import type { TaskPushLookup } from '../worktask/taskPushRecord';
import type { BotSentRecord } from './budget';
import { redactStoredSecrets } from './secretRedaction';
import type { BotKeyUse } from './vaultLog';

const WINDOW_MS = BOT_ACTIVITY_DAYS * 24 * 3600_000;
/** The records are read moments apart. */
const CLOCK_SLACK_MS = 60_000;
const TITLE_MAX = 200;
/** factoryStop.ts STOPPED_BY_OWNER, as a task's fact carries it. */
const STOPPED = 'stopped by owner';

/** A repository a bot had, from when until when. */
export interface RepoSpan {
  repo: string;
  from: number;
  until: number;
}

export interface BotActivitySources {
  now: number;
  bot: Pick<BotProfile, 'id' | 'engine' | 'web' | 'createdAt'>;
  /** What it could send by itself (budget.ts). */
  could: BotSentRecord;
  /** The repositories it had in these days, and when. */
  repos: readonly RepoSpan[];
  /** The bot's facts and the merge lane's, oldest first; null: no log. */
  facts: { facts: readonly Fact[]; since: number } | null;
  /** Its rows in the task ledger; not `whole`: it could not be read. Rows of
   *  up to `lostUpTo` may be missing. */
  tasks: { rows: LedgerEntry[]; whole: boolean; lostUpTo: number };
  /** The commit main last pushed for a task (taskPushRecord.ts). */
  pushed: (taskId: string) => TaskPushLookup;
  /** When; undefined: not kept. */
  pushedAt: (taskId: string) => number | undefined;
  /** The pull request of a task, by task id. */
  prs: ReadonlyMap<string, { number: number; repo: string }>;
  /** ApprovalService.sentFor; null: approvals are off (unreadable). */
  acts: { sent: ReadonlyArray<{ request: ApprovalView; unconfirmed?: true }>; lostUpTo: number; unread?: true } | null;
  /** The merge outbox; null: it is not up. */
  merges: readonly MergeEffect[] | null;
  keys: { uses: readonly BotKeyUse[]; since?: number; unread?: true } | null;
  commands: { at: readonly number[]; since?: number; unread?: true } | null;
  made: readonly BotFileRecord[] | null;
  /** The size of a file it made; null: it is gone. */
  sizeOf: (path: string) => Promise<number | null>;
  /** null: the daemon did not say. `kept`: how many removed ones it keeps. */
  guests: { list: readonly GuestBotView[]; kept: number; since: number } | null;
  /** The owner's view of the cards of a workspace. */
  cards: (workspaceId: string, match: (c: RoomCard) => boolean) => { cards: readonly RoomCard[]; whole: boolean; lostUpTo: number };
}

/** One line of the bot's or a worker's words: masked first, then without
 *  hidden characters and flattened, and masked again as it reads then. */
export function activityText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const flat = withoutHiddenText(redactSecrets(redactStoredSecrets(raw))).replace(/\s+/g, ' ').trim();
  const text = redactSecrets(redactStoredSecrets(flat));
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1)}…` : text;
}

/** Only a web address opens. */
const link = (url: unknown): { url?: string } => (typeof url === 'string' && /^https:\/\/\S+$/.test(url) ? { url } : {});
const prLink = (repo: string, n: number): string | undefined => (repo.startsWith('github.com/') ? `https://${repo}/pull/${n}` : undefined);
const isReach = (v: unknown): v is TaskReach[] => Array.isArray(v) && v.length > 0 && v.every((r) => (TASK_REACH as readonly unknown[]).includes(r));
const dayOf = (at: number): string => new Date(at).toDateString();

/** Whether the bot had the repository then. */
const hadRepo = (repos: readonly RepoSpan[], repo: string | null, at: number): boolean => repos.some((r) => r.repo === repo && at >= r.from && at <= r.until);

/** The facts the list reads. Pure. */
export function activityFact(botId: string, repos: readonly RepoSpan[]): (f: Fact) => boolean {
  return (f) => ((f.kind === 'task.done' || f.kind === 'task.failed' || f.kind === 'schedule.fired') && f.ref?.botId === botId)
    || (f.kind === 'merge.done' && f.payload.approvedBy === 'lane' && hadRepo(repos, normalizeRepoKey(f.repoKey), f.at));
}

/** What of a task wmux saw go out, as its row says it. */
const opened = (pr: { number: number; repo: string }): { out: true; pr: number; url?: string } => ({ out: true, pr: pr.number, ...link(prLink(pr.repo, pr.number)) });

export async function listBotActivity(s: BotActivitySources): Promise<BotActivityList> {
  const after = s.now - WINDOW_MS;
  // Nothing of the bot's is older than the bot.
  const begins = Math.max(after, s.bot.createdAt) + CLOCK_SLACK_MS;
  const botId = s.bot.id;
  const rows: BotActivityRow[] = [];
  const notes: BotActivityNotes = {};
  const cut: NonNullable<BotActivityNotes['cut']> = [];
  const short = (what: (typeof cut)[number]['what'], since?: number): void => {
    if (since === undefined || since > begins) cut.push({ what, ...(since === undefined ? {} : { since }) });
  };

  // Tasks and routines.
  const reach = new Set<TaskReach>();
  const titles = new Map<string, string>();
  const ended = new Map<string, Fact>();
  const live = new Map(s.tasks.rows.map((r) => [r.id, r]));
  let unknownBefore = 0;
  const merged = new Set<string>();
  for (const f of s.facts?.facts ?? []) {
    if (f.at < after) continue;
    if (f.kind === 'schedule.fired') {
      const { routineId } = f.payload;
      if (typeof routineId === 'string') rows.push({ id: f.id, at: f.at, kind: 'routine', routineId, title: activityText(f.payload.title) });
    } else if (f.kind === 'merge.done') {
      const repo = normalizeRepoKey(f.repoKey);
      if (repo && f.ref?.pr) merged.add(`${repo}#${f.ref.pr}`);
      if (repo && f.ref?.pr) rows.push({ id: f.id, at: f.at, out: true, kind: 'act', act: 'merge', number: f.ref.pr, repo, ...link(prLink(repo, f.ref.pr)), by: 'lane' });
    } else if (f.ref?.taskId) {
      ended.set(f.ref.taskId, f);
    }
  }
  const push = new Map<string, TaskPushLookup>();
  const pushOf = (taskId: string): TaskPushLookup => {
    const seen = push.get(taskId) ?? s.pushed(taskId);
    push.set(taskId, seen);
    return seen;
  };
  const isPushed = (taskId: string): boolean => ![null, 'unknown'].includes(pushOf(taskId)) && (s.pushedAt(taskId) ?? s.now) >= after;
  /** What of a task wmux saw go out. */
  const seenOut = (taskId: string): Partial<Extract<BotActivityRow, { kind: 'task' }>> => {
    const pr = s.prs.get(taskId);
    return pr ? opened(pr) : isPushed(taskId) ? { out: true, pushed: true } : {};
  };
  /** What a task could reach, less what is known of it. */
  const count = (taskId: string, r: TaskReach[] | undefined, at: number): void => {
    if (!r) unknownBefore = Math.max(unknownBefore, at);
    // A research worker searches the web, too.
    for (const k of r ?? []) if (!(k === 'code' && seenOut(taskId).out)) reach.add(k === 'research' ? 'web' : k);
  };
  for (const [taskId, f] of ended) {
    const row = live.get(taskId);
    const title = activityText(f.payload.title);
    titles.set(taskId, title);
    count(taskId, isReach(f.payload.reach) ? f.payload.reach : row && taskReach(row), f.at);
    const threadId = parseThreadId(f.payload.threadId);
    rows.push({
      id: f.id, at: f.at, kind: 'task', taskId, title,
      ended: f.kind === 'task.done' ? 'done' : f.payload.summary === STOPPED ? 'stopped' : 'failed',
      ...(threadId ? { threadId } : {}),
      ...seenOut(taskId),
    });
  }
  // One still at work has no fact yet, and may have sent something: a row
  // once its pull request is known.
  for (const r of live.values()) {
    titles.set(r.id, titles.get(r.id) ?? activityText(r.title));
    if (ended.has(r.id) || r.updatedAt < after) continue;
    count(r.id, taskReach(r), r.updatedAt);
    const out = seenOut(r.id);
    const thread = parseThreadId(r.dispatch?.threadId);
    if (out.out) rows.push({ id: `task:${r.id}`, at: r.updatedAt, kind: 'task', taskId: r.id, title: titles.get(r.id) ?? '', ended: 'working', ...(thread ? { threadId: thread } : {}), ...out });
  }
  // A worker that ran again long after its task's fact and row were gone.
  let ranAgain = false;
  for (const w of new Map((s.could.workers ?? []).map((x) => [x.taskId, x])).values()) {
    const row = live.get(w.taskId);
    if (w.at < after || ended.has(w.taskId) || (row && row.updatedAt >= after)) continue;
    if (row && taskReach(row)) count(w.taskId, taskReach(row), w.at);
    else ranAgain = true;
    if (!isPushed(w.taskId)) continue;
    const at = s.pushedAt(w.taskId);
    // Of when is not known: perhaps long before these days.
    if (at === undefined) push.set(w.taskId, 'unknown');
    else rows.push({ id: `push:${w.taskId}`, at, out: true, kind: 'act', act: 'push' });
  }
  if (!s.facts || !s.tasks.whole) short('tasks');
  else short('tasks', Math.max(s.facts.since, s.tasks.lostUpTo, s.could.lostUpTo ?? 0));
  if ([...push.values()].includes('unknown')) short('pushes');
  if (reach.size > 0 || ranAgain) notes.tasks = TASK_REACH.filter((r): r is Exclude<TaskReach, 'research'> => r !== 'research' && reach.has(r));
  const from = s.could.from ?? s.now;
  if (from > begins) unknownBefore = Math.max(unknownBefore, from);
  if (unknownBefore > 0) notes.unknownBefore = unknownBefore;

  // What main did for it on GitHub.
  if (!s.acts || s.acts.unread || !s.merges) short('acts');
  else short('acts', s.acts.lostUpTo);
  for (const { request: r, unconfirmed } of s.acts?.sent ?? []) {
    if (r.updatedAt < after) continue;
    const repo = normalizeRepoKey(r.repoKey) ?? r.repoKey;
    const number = r.prNumber ?? r.issueNumber ?? r.result?.number ?? (r.act && 'number' in r.act ? r.act.number : undefined);
    rows.push({
      id: r.requestId, at: r.updatedAt, out: true, kind: 'act', act: r.action as ActAction | 'merge', repo,
      ...(number ? { number } : {}), ...(r.act?.kind === 'release' ? { tag: activityText(r.act.tagName) } : {}),
      ...link(r.result?.url ?? (r.action === 'merge' && number ? prLink(repo, number) : undefined)),
      ...(unconfirmed ? { unconfirmed } : {}),
    });
  }
  // A merge of the lane whose end is not known has no fact, and one that is
  // done may have lost its own.
  for (const e of s.merges ?? []) {
    const repo = normalizeRepoKey(e.repoKey);
    if (e.approvedBy !== 'lane' || !['inFlight', 'uncertain', 'done'].includes(e.status) || e.updatedAt < after || !repo || !hadRepo(s.repos, repo, e.updatedAt) || merged.has(`${repo}#${e.prNumber}`)) continue;
    rows.push({ id: e.id, at: e.updatedAt, out: true, kind: 'act', act: 'merge', number: e.prNumber, repo, ...link(prLink(repo, e.prNumber)), by: 'lane', ...(e.status === 'done' ? {} : { unconfirmed: true as const }) });
  }

  // Keys and sign-ins, one row for each task.
  if (!s.keys || s.keys.unread) short('keys');
  else if (s.keys.since) short('keys', s.keys.since);
  const given = new Map<string, Extract<BotActivityRow, { kind: 'keys' }>>();
  for (const u of s.keys?.uses ?? []) {
    if (u.at < after) continue;
    const id = `keys:${u.taskId ?? u.at}`;
    const row = given.get(id) ?? { id, at: u.at, kind: 'keys' as const, keys: [], signIns: [] };
    const title = row.title || (u.taskId && titles.get(u.taskId)) || activityText(u.title);
    given.set(id, {
      ...row, at: Math.max(row.at, u.at),
      keys: [...new Set([...row.keys, ...u.items.map(activityText)])],
      signIns: [...new Set([...row.signIns, ...u.signIns.map(activityText)])],
      ...(title ? { title } : {}),
    });
  }
  rows.push(...given.values());

  // Commands: one row a day, at the last one.
  if (!s.commands || s.commands.unread) short('commands');
  else if (s.commands.since) short('commands', s.commands.since);
  const days = new Map<string, number>();
  for (const at of s.commands?.at ?? []) if (at >= after) days.set(dayOf(at), Math.max(days.get(dayOf(at)) ?? 0, at));
  for (const [day, at] of days) rows.push({ id: `commands:${day}`, at, kind: 'commands' });

  // Files it made in its work folder.
  if (!s.made) short('files');
  const allMade = (s.made ?? []).filter((f) => f.at >= after).sort((a, b) => b.at - a.at);
  const made = allMade.slice(0, BOT_ACTIVITY_MAX);
  rows.push(...await Promise.all(made.map(async (f): Promise<BotActivityRow> => {
    const bytes = await s.sizeOf(f.path);
    return { id: `file:${f.path}`, at: f.at, kind: 'file', path: f.path, name: activityText(f.path.split('/').at(-1)), ...(bytes === null ? {} : { file: { mediaType: roomFileMediaType(f.path), bytes } }) };
  })));

  // Conversations a guest reads along in: what the bot said there went out.
  if (!s.guests) short('guests');
  else {
    const removed = s.guests.list.filter((g) => g.revokedAt).map((g) => Date.parse(g.revokedAt ?? ''));
    short('guests', Math.max(s.guests.since, removed.length >= s.guests.kept ? Math.min(...removed) : 0));
    let whole = true;
    let lostUpTo = 0;
    for (const g of s.guests.list) {
      const from = Math.max(after, Date.parse(g.createdAt) || 0);
      const to = g.revokedAt ? Date.parse(g.revokedAt) : s.now;
      if (to < after) continue;
      const said = s.cards(g.scope.workspaceId, (c) => c.threadId === g.scope.threadId && c.actor.kind === 'bot' && c.actor.botId === botId && guestSeesCard(c, from) && c.at <= to);
      whole &&= said.whole;
      lostUpTo = Math.max(lostUpTo, said.lostUpTo);
      const at = said.cards.reduce((m, c) => Math.max(m, c.at), 0);
      if (at > 0) rows.push({ id: `guest:${g.guestId}`, at, out: true, kind: 'guest', name: activityText(g.name), threadId: g.scope.threadId });
    }
    short('messages', whole ? lostUpTo : undefined);
  }

  if (s.bot.engine.kind !== 'claude-sdk' || (s.could.ownTools ?? 0) >= after) notes.ownTools = true;
  // Its own searches and opened pages, one row a day; before they were kept
  // only that there may have been some is known.
  const uses = s.could.webUses ?? { from: s.now, searches: [], pages: [] };
  const web = new Map<string, Extract<BotActivityRow, { kind: 'web' }>>();
  for (const what of ['searches', 'pages'] as const) {
    for (const at of uses[what]) {
      if (at < after) continue;
      const id = `web:${dayOf(at)}`;
      const row = web.get(id) ?? { id, at, out: true, kind: 'web' as const, searches: 0, pages: 0 };
      web.set(id, { ...row, at: Math.max(row.at, at), [what]: row[what] + 1 });
    }
  }
  rows.push(...web.values());
  if (uses.from > begins && (s.bot.web || (s.could.web ?? 0) >= after)) notes.searchBefore = uses.from;
  if ((s.could.panes ?? 0) >= after) notes.panes = true;
  if (cut.length > 0) notes.cut = cut;

  rows.sort((a, b) => b.at - a.at);
  // What went out is never what is left out.
  let room = BOT_ACTIVITY_MAX - rows.filter((r) => r.out).length;
  const kept = rows.filter((r) => r.out || (room -= 1) >= 0);
  return { ok: true, rows: kept, ...(kept.length < rows.length || made.length < allMade.length ? { more: true as const } : {}), notes };
}
