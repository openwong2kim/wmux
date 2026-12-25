// ─── What a bot did: gathered from the records wmux keeps (main) ───────────
//
// shared/botActivity.ts. Nothing is stored for it. Every source says whether
// it goes back the whole 30 days; one that does not, or could not be read,
// is named in the notes and never read as "nothing happened".
//
// Rows are built field by field: a fact's payload, an approval or a log's
// line is never handed on whole.
import { BOT_ACTIVITY_DAYS, BOT_ACTIVITY_MAX, type BotActivityList, type BotActivityNotes, type BotActivityRow } from '../../shared/botActivity';
import { ACT_ACTIONS, type ActAction } from '../../shared/botApproval';
import type { BotProfile } from '../../shared/bot';
import type { Fact } from '../../shared/facts';
import type { GuestBotView } from '../../shared/guestBots';
import { TASK_REACH, taskReach, type LedgerEntry, type TaskReach } from '../../shared/ledger';
import { redactSecrets } from '../../shared/redactSecrets';
import { normalizeRepoKey } from '../../shared/repoKey';
import { dmThreadId, parseThreadId, type RoomCard } from '../../shared/room';
import { APPROVAL_LIMITS, type ApprovalView } from './approvals';
import type { BotFileRecord } from './botFileRecords';
import { roomFileMediaType } from './roomFiles';
import { redactStoredSecrets } from './secretRedaction';
import type { BotKeyUse } from './vaultLog';

const WINDOW_MS = BOT_ACTIVITY_DAYS * 24 * 3600_000;
const TITLE_MAX = 200;
/** factoryStop.ts STOPPED_BY_OWNER, as a task's fact carries it. */
const STOPPED = 'stopped by owner';

export interface BotActivitySources {
  now: number;
  bot: Pick<BotProfile, 'id' | 'engine' | 'web' | 'repo'>;
  /** The bot's facts and the merge lane's, oldest first; null: no log. */
  facts: { facts: readonly Fact[]; since: number } | null;
  /** Its rows in the task ledger; null: could not be read. */
  tasks: readonly LedgerEntry[] | null;
  /** The pull request of a task, by task id. */
  prs: ReadonlyMap<string, { number: number }>;
  /** Every request main keeps; null: approvals are off (unreadable). */
  approvals: readonly ApprovalView[] | null;
  keys: { uses: readonly BotKeyUse[]; since?: number; unread?: true } | null;
  commands: { at: readonly number[]; since?: number; unread?: true } | null;
  made: readonly BotFileRecord[] | null;
  /** The size of a file it made; null: it is gone. */
  sizeOf: (path: string) => Promise<number | null>;
  /** null: the daemon did not say. `kept`: how many removed ones it keeps. */
  guests: { list: readonly GuestBotView[]; kept: number } | null;
  /** The owner's view of the cards of a workspace. */
  cards: (workspaceId: string, match: (c: RoomCard) => boolean) => { cards: readonly RoomCard[]; whole: boolean };
  workspaceId: string;
  /** When it last searched or read the web itself (budget.ts). */
  lastWeb?: number;
  /** The clientPostId prefix of a pane hand-off's line. */
  handPrefix: string;
}

/** One line of the bot's or a worker's words: masked first, then flattened,
 *  and masked again as it reads then. */
export function activityText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const flat = redactSecrets(redactStoredSecrets(raw)).replace(/\s+/g, ' ').trim();
  const text = redactSecrets(redactStoredSecrets(flat));
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1)}…` : text;
}

/** Only a web address opens. */
const link = (url: unknown): { url?: string } => (typeof url === 'string' && /^https:\/\/\S+$/.test(url) ? { url } : {});
const prLink = (repo: string, n: number): string => `https://${repo}/pull/${n}`;
const isReach = (v: unknown): v is TaskReach[] => Array.isArray(v) && v.length > 0 && v.every((r) => (TASK_REACH as readonly unknown[]).includes(r));
const dayOf = (at: number): string => new Date(at).toDateString();

/** The facts the list reads. Pure. */
export function activityFact(botId: string, repoKey: string | null): (f: Fact) => boolean {
  return (f) => ((f.kind === 'task.done' || f.kind === 'task.failed' || f.kind === 'schedule.fired') && f.ref?.botId === botId)
    || (f.kind === 'merge.done' && f.payload.approvedBy === 'lane' && !!repoKey && normalizeRepoKey(f.repoKey) === repoKey);
}

/** An approved act that is not known to have failed before it was sent. */
function mayHaveGoneOut(r: ApprovalView): boolean {
  if (r.state === 'approved') return r.act ? r.actStatus === 'inFlight' || r.actStatus === 'uncertain' : !!r.effectId;
  // A refusal may carry what it still made; one that is stale had been tried.
  return r.state === 'refused' && (!!r.result || r.actStatus === 'uncertain' || (r.refusal ?? '').includes('approval-stale'));
}

export async function listBotActivity(s: BotActivitySources): Promise<BotActivityList> {
  const after = s.now - WINDOW_MS;
  const botId = s.bot.id;
  const rows: BotActivityRow[] = [];
  const notes: BotActivityNotes = {};
  const cut: NonNullable<BotActivityNotes['cut']> = [];
  const short = (what: (typeof cut)[number]['what'], since?: number): void => {
    if (since === undefined || since > after) cut.push({ what, ...(since === undefined ? {} : { since }) });
  };

  // Tasks and routines.
  const reach = new Set<TaskReach>();
  const titles = new Map<string, string>();
  const ended = new Map<string, Fact>();
  const live = new Map((s.tasks ?? []).map((r) => [r.id, r]));
  let unknownBefore = 0;
  for (const f of s.facts?.facts ?? []) {
    if (f.at < after) continue;
    if (f.kind === 'schedule.fired') {
      const { routineId } = f.payload;
      if (typeof routineId === 'string') rows.push({ id: f.id, at: f.at, kind: 'routine', routineId, title: activityText(f.payload.title) });
    } else if (f.kind === 'merge.done') {
      const repo = normalizeRepoKey(f.repoKey);
      if (repo && f.ref?.pr) rows.push({ id: f.id, at: f.at, out: true, kind: 'act', act: 'merge', number: f.ref.pr, repo, url: prLink(repo, f.ref.pr), by: 'lane' });
    } else if (f.ref?.taskId) {
      ended.set(f.ref.taskId, f);
    }
  }
  /** What a task could reach, less what is known of it. */
  const count = (taskId: string, r: TaskReach[] | undefined, at: number): void => {
    if (!r) unknownBefore = Math.max(unknownBefore, at);
    for (const k of r ?? []) if (k !== 'research' && !(k === 'code' && s.prs.has(taskId))) reach.add(k);
  };
  for (const [taskId, f] of ended) {
    const row = live.get(taskId);
    const title = activityText(f.payload.title);
    titles.set(taskId, title);
    count(taskId, isReach(f.payload.reach) ? f.payload.reach : row && taskReach(row), f.at);
    const pr = s.prs.get(taskId)?.number;
    const repo = normalizeRepoKey(row?.dispatch?.repoKey ?? s.bot.repo?.repoKey);
    const threadId = parseThreadId(f.payload.threadId);
    rows.push({
      id: f.id, at: f.at, kind: 'task', taskId, title,
      ended: f.kind === 'task.done' ? 'done' : f.payload.summary === STOPPED ? 'stopped' : 'failed',
      ...(threadId ? { threadId } : {}),
      ...(pr ? { out: true as const, pr, ...(repo ? { url: prLink(repo, pr) } : {}) } : {}),
    });
  }
  // One still at work has no fact yet, and may have sent something.
  for (const r of live.values()) {
    titles.set(r.id, titles.get(r.id) ?? activityText(r.title));
    if (!ended.has(r.id) && r.updatedAt >= after) count(r.id, taskReach(r), r.updatedAt);
  }
  if (!s.facts || !s.tasks) short('tasks');
  else short('tasks', s.facts.since);
  if (reach.size > 0) notes.tasks = TASK_REACH.filter((r): r is Exclude<TaskReach, 'research'> => r !== 'research' && reach.has(r));
  if (unknownBefore > 0) notes.unknownBefore = unknownBefore;

  // What main did for it on GitHub.
  if (!s.approvals) short('acts');
  else {
    if (s.approvals.length >= APPROVAL_LIMITS.REQUESTS_MAX) short('acts', Math.min(...s.approvals.map((r) => r.updatedAt)));
    for (const r of s.approvals) {
      if (r.botId !== botId || r.updatedAt < after || (r.action !== 'merge' && !ACT_ACTIONS.has(r.action))) continue;
      // An act without its pin (an older build's) is only recorded.
      if (r.action !== 'merge' && !r.act) continue;
      const unconfirmed = r.state !== 'executed';
      if (unconfirmed && !mayHaveGoneOut(r)) continue;
      const repo = normalizeRepoKey(r.repoKey) ?? r.repoKey;
      const number = r.prNumber ?? r.issueNumber ?? r.result?.number ?? (r.act && 'number' in r.act ? r.act.number : undefined);
      rows.push({
        id: r.requestId, at: r.updatedAt, out: true, kind: 'act', act: r.action as ActAction | 'merge', repo,
        ...(number ? { number } : {}), ...(r.act?.kind === 'release' ? { tag: activityText(r.act.tagName) } : {}),
        ...link(r.result?.url ?? (r.action === 'merge' && number ? prLink(repo, number) : undefined)),
        ...(unconfirmed ? { unconfirmed: true as const } : {}),
      });
    }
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
  const made = [...(s.made ?? [])].filter((f) => f.at >= after).sort((a, b) => b.at - a.at).slice(0, BOT_ACTIVITY_MAX);
  rows.push(...await Promise.all(made.map(async (f): Promise<BotActivityRow> => {
    const bytes = await s.sizeOf(f.path);
    return { id: `file:${f.path}`, at: f.at, kind: 'file', path: f.path, ...(bytes === null ? {} : { file: { mediaType: roomFileMediaType(f.path), bytes } }) };
  })));

  // Conversations a guest reads along in: what the bot said there went out.
  if (!s.guests) short('guests');
  else {
    const removed = s.guests.list.filter((g) => g.revokedAt).map((g) => Date.parse(g.revokedAt ?? ''));
    if (removed.length >= s.guests.kept) short('guests', Math.min(...removed));
    let whole = true;
    for (const g of s.guests.list) {
      const from = Math.max(after, Date.parse(g.createdAt) || 0);
      const to = g.revokedAt ? Date.parse(g.revokedAt) : s.now;
      if (to < after) continue;
      const said = s.cards(g.scope.workspaceId, (c) => c.threadId === g.scope.threadId && c.actor.kind === 'bot' && c.actor.botId === botId && c.at >= from && c.at <= to);
      whole &&= said.whole;
      const at = said.cards.reduce((m, c) => Math.max(m, c.at), 0);
      if (at > 0) rows.push({ id: `guest:${g.guestId}`, at, out: true, kind: 'guest', name: activityText(g.name), threadId: g.scope.threadId });
    }
    if (!whole) short('messages');
  }

  if (s.bot.engine.kind !== 'claude-sdk') notes.ownTools = true;
  if (s.bot.web || (s.lastWeb ?? 0) >= after) notes.search = true;
  const handed = s.cards(s.workspaceId, (c) => c.threadId === dmThreadId(botId) && c.at >= after && !!c.clientPostId?.startsWith(s.handPrefix));
  if (handed.cards.length > 0) notes.panes = true;
  if (!handed.whole && !cut.some((c) => c.what === 'messages')) short('messages');
  if (cut.length > 0) notes.cut = cut;

  rows.sort((a, b) => b.at - a.at);
  // What went out is never what is left out.
  let room = BOT_ACTIVITY_MAX - rows.filter((r) => r.out).length;
  const kept = rows.filter((r) => r.out || (room -= 1) >= 0);
  return { ok: true, rows: kept, ...(kept.length < rows.length ? { more: true as const } : {}), notes };
}
