// Pure display helpers for rooms and bot chats: labels, times and the one
// state word a card may colour.
import { PAGE_CARD_WORDS, PAGE_FIRSTS, PAGE_STUCK, PAGE_TROUBLES, PAGE_UNTOLD } from '../../../shared/botRoutine';
import { BOT_ROLES, botTemplate, type BotRole, type BotTemplate } from '../../../shared/bot';
import type { Party } from '../../../shared/handoff';
import type { CardKind, RoomCard, ThreadId, ThreadSummary } from '../../../shared/room';
import { MEMORY_CARD_WORDS, SKILL_CARD_LINES } from '../../../shared/botSkill';
import type { FactoryBotRow } from './factoryPorts';
import { approvalLine, approvalTitle } from './approvalWords';
import { getLocale } from '../../i18n';
import { closesFence, fenceOpenLength } from '../../../shared/markdownFence';
import { APP_NOT_ANSWERED, RESUMABLE_NOTICE_CODES } from '../../../shared/phoneRoomNotices';
import { describeDays, describeMonthly, formatWhen } from '../Schedules/format';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** A thread's reference, short: `owner/repo#12` (github.com dropped), a
 *  task or handoff id, or the localized General (or 1:1, or group chat). */
export function threadRef(threadId: ThreadId, t: T): string {
  if (threadId === 'general') return t('room.thread.general');
  // A bot's 1:1 with the owner: never its id.
  if (threadId.startsWith('dm:')) return t('room.thread.dm');
  // A group chat the owner made: never its id.
  if (threadId.startsWith('group:')) return t('room.thread.group');
  const numbered = /^(pr|issue):(.+)#(\d+)$/.exec(threadId);
  if (numbered) {
    const repo = numbered[2].replace(/^github\.com\//, '');
    return `${repo}#${numbered[3]}`;
  }
  const opaque = /^(task|handoff|plan|report):(.+)$/.exec(threadId);
  return opaque ? `${opaque[1]} ${opaque[2]}` : threadId;
}

/** A thread's name as the owner reads it, never an internal id: a PR or an
 *  issue keeps its reference, a task its title (`taskTitle`, when known), a
 *  request the owner's words that opened it (`requestTitle`, when known),
 *  and a task, request, plan or report otherwise its kind word. Pure. */
export function threadLabel(
  threadId: ThreadId,
  t: T,
  taskTitle?: (taskId: string) => string | null | undefined,
  requestTitle?: (threadId: ThreadId) => string | null | undefined,
): string {
  if (threadId === 'general') return t('room.thread.general');
  if (/^(pr|issue):(.+)#(\d+)$/.test(threadId)) return threadRef(threadId, t);
  const opaque = /^(task|handoff|plan|report):(.+)$/.exec(threadId);
  if (!opaque) return threadRef(threadId, t);
  const title = opaque[1] === 'task' ? taskTitle?.(opaque[2])?.trim()
    : opaque[1] === 'handoff' ? requestTitle?.(threadId)?.trim()
    : undefined;
  if (title) return title;
  return t(`room.thread.${opaque[1]}`);
}

/** Each request thread's name: the first line of the owner's message that
 *  opened it (the card main links from the thread's opening hop,
 *  refs.requestCardId). Pure. */
export function requestTitles(cards: readonly RoomCard[]): Map<ThreadId, string> {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const out = new Map<ThreadId, string>();
  for (const c of cards) {
    const id = c.refs?.requestCardId;
    // Only main's line for the hop that opened this very thread names it.
    if (!id || out.has(c.threadId) || c.actor.kind !== 'system' || c.threadId !== `handoff:${c.refs?.handoffId}`) continue;
    const request = byId.get(id);
    // The request was said in General, a coordinator's 1:1 or a group chat.
    const own = request?.kind === 'human' && (request.threadId === 'general' || request.threadId.startsWith('dm:') || request.threadId.startsWith('group:')) && request.workspaceId === c.workspaceId;
    const line = own ? request.title.split('\n')[0].trim() : '';
    if (line) out.set(c.threadId, line);
  }
  return out;
}

/** Whether a thread is named by its PR or issue reference (shown in mono). */
export function isRefThread(threadId: string): boolean {
  return /^(pr|issue):/.test(threadId);
}

/** A `routine` card's body as the owner reads it: the schedule line main
 *  writes first, without the instructions the bot gave itself (those name
 *  tools and ids). Pure. */
export function routineCardBody(body: string | undefined): string {
  return (body ?? '').trim().split(/\n\s*\n/)[0]?.trim() ?? '';
}

/** What main's routine cards say (main/factory/routines.ts), in its own words:
 *  the keys `room.routine.card.<key>`. */
const ROUTINE_CARD_TITLES: Readonly<Record<string, string>> = {
  'Routine created': 'created', 'Routine changed': 'changed', 'Routine paused': 'paused', 'Routine paused (stopped)': 'stopped',
  'Routine resumed': 'resumed', 'Routine deleted': 'deleted', 'Routine missed': 'missed', "Couldn't start": 'notStarted', "Couldn't run again": 'notRunAgain',
  'Routine reports here now': 'moved', 'Routine reports here again': 'back',
  // Its card has a notice of its own (app.routineFailed); its row in the inbox only this.
  'No report': 'noReport',
};
const ROUTINE_NOT_STARTED: ReadonlyArray<[RegExp, string]> = [
  [/^The bot's queue was full, so this run was not queued\.$/, 'full'],
  [/^An earlier try failed, and the retry waited more than (\d+) h, so it was dropped\.$/, 'retryDropped'],
  [/^It waited more than (\d+) h while the bot was busy, parked or out of turns, so it was dropped\.$/, 'dropped'],
];
/** Why a routine reports in the 1:1 now (ROUTINE_MOVED there). */
const ROUTINE_MOVED: Readonly<Record<string, string>> = {
  'Its bot is no longer in the group chat it was set in.': 'left', 'The group chat it was set in was deleted.': 'deleted', 'Its bot can no longer post where it was set.': 'other',
  'The saved list of group chats cannot be read, so the one it was set in is closed for now.': 'unreadable',
};
/** Why main paused a routine that new files start (its FILES_STOPS). */
const ROUTINE_FILES_STOPS: ReadonlyArray<[string, string]> = [
  ['Its folder is not connected', 'disconnected'], ["The bot's file tools", 'switched_off'], ['Its folder holds more names', 'many'], ['A newer version of wmux keeps', 'newer'],
];
const ROUTINE_FILES_MAY = 'In a run it reads only that folder, ';
const ROUTINE_PAGE_MAY = 'wmux opens the page by itself, ';
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** main's schedule line (scheduleLabel, and the quiet hours) in the reader's
 *  language, or null when it is no such line. */
function routineScheduleLine(line: string, t: T): string | null {
  const m = /^(.+?)(?:, quiet (\d\d:\d\d)–(\d\d:\d\d))?$/.exec(line);
  if (!m) return null;
  const every = /^every (\d+) (min|h)$/.exec(m[1]);
  const daily = /^(daily|(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)(?:, (?:Sun|Mon|Tue|Wed|Thu|Fri|Sat))*) at (\d\d:\d\d)$/.exec(m[1]);
  const once = /^once on (\d{4})-(\d\d)-(\d\d) at (\d\d):(\d\d)$/.exec(m[1]);
  const monthly = /^monthly on (?:the last day|day (\d+)(?: \(or the last day\))?) at (\d\d:\d\d)$/.exec(m[1]);
  const files = /^when new (?:([a-z0-9]{1,12}(?:, [a-z0-9]{1,12})*) )?files come into (.+)$/.exec(m[1]);
  const page = /^when (?:something new is on|(the part from|) ?("(?:[^"\\]|\\.)*") (on changes on|comes on|is gone from)) (\S+), looked at (every \d+ (?:min|h))$/.exec(m[1]);
  if (page) {
    const words = page[2] ? String(JSON.parse(page[2])) : '';
    const key = !page[2] ? 'page' : page[1] ? 'pagePart' : page[3] === 'comes on' ? 'pageWord' : 'pageGone';
    return `${t(`schedules.routines.${key}`, { page: page[4], words })} · ${routineScheduleLine(page[5], t)}${m[2] ? ` · ${t('room.routine.card.quiet', { from: m[2], to: m[3] })}` : ''}`;
  }
  const said = files ? t(files[1] ? 'schedules.routines.filesOf' : 'schedules.routines.files', { folder: files[2], endings: files[1] ?? '' })
    : monthly ? describeMonthly(Number(monthly[1] ?? 31), monthly[2])
    : every ? t(every[2] === 'h' ? 'schedules.routines.everyHours' : 'schedules.routines.everyMinutes', { count: Number(every[1]) })
    : daily ? `${daily[1] === 'daily' ? t('schedules.daily') : describeDays(daily[1].split(', ').map((d) => DAY_NAMES.indexOf(d)))} ${daily[2]}`
      : once ? t('schedules.routines.once', { when: formatWhen(new Date(+once[1], +once[2] - 1, +once[3], +once[4], +once[5]).getTime()) }) : null;
  return said && m[2] ? `${said} · ${t('room.routine.card.quiet', { from: m[2], to: m[3] })}` : said;
}

/** A routine's card in the reader's language: main's words of it, and its
 *  schedule and apps. The routine's title stays as written, and a line this
 *  build does not know too. What is stored, and what a bot reads, is English. */
export function routineCardText(card: Pick<RoomCard, 'kind' | 'title' | 'body'>, t: T): { title: string; body: string } | null {
  const at = card.kind === 'routine' ? card.title.indexOf(': ') : -1;
  const key = at > 0 ? ROUTINE_CARD_TITLES[card.title.slice(0, at)] : undefined;
  if (!key) return null;
  const lines = routineCardBody(card.body).split('\n').map((line, i) => {
    if (key === 'notStarted' || key === 'notRunAgain') {
      for (const [re, why] of ROUTINE_NOT_STARTED) {
        const m = re.exec(line);
        if (m) return t(`room.routine.card.why.${why}`, { hours: Number(m[1] ?? 0) });
      }
      return line;
    }
    const late = key === 'missed' && i === 0 ? /^It was due on (\d{4})-(\d\d)-(\d\d) at (\d\d):(\d\d), more than (\d+) days ago, so it did not run\.$/.exec(line) : null;
    if (late) return t('room.routine.card.why.late', { when: formatWhen(new Date(+late[1], +late[2] - 1, +late[3], +late[4], +late[5]).getTime()), days: Number(late[6]) });
    if (key === 'moved' && ROUTINE_MOVED[line]) return t(`room.routine.card.moved.${ROUTINE_MOVED[line]}`);
    const stop = key === 'paused' && i === 0 ? ROUTINE_FILES_STOPS.find(([start]) => line.startsWith(start)) : undefined;
    if (stop) return t(`schedules.routines.paused.files.${stop[1]}`);
    if (key === 'paused' && i === 0 && line.startsWith('The bot may not use the web any more')) return t('schedules.routines.paused.web');
    if (i > 0 && line.startsWith(ROUTINE_FILES_MAY)) return t('schedules.newFiles.may');
    if (i > 0 && line.startsWith(ROUTINE_PAGE_MAY)) return t('schedules.routines.pageMay');
    const apps = i > 0 ? /^Reads: (.+)$/.exec(line) : null;
    if (apps) return t('room.routine.card.reads', { apps: apps[1] });
    return (i === 0 ? routineScheduleLine(line, t) : null) ?? line;
  });
  const title = t(`room.routine.card.${key}`, { routine: card.title.slice(at + 2) });
  // The timeline shows a routine's line by its title alone: why belongs there.
  return { title: key === 'moved' && lines[0] ? `${title} · ${lines[0]}` : title, body: lines.join('\n') };
}

/** The machine reasons main appends to a line: a trailing run of inline
 *  codes shaped `predicate:reason` or `lane-paused` (a dash or a colon, so
 *  an ordinary word in backticks is never one). */
const TRAILING_REASON_CODES = /(?:\s*`[a-z0-9]+(?:-[a-z0-9]+)*(?::[a-z0-9]+(?:-[a-z0-9]+)*)?`)+\s*$/;
const REASON_CODE_SHAPE = /^`[a-z0-9]+(?:(?:-|:)[a-z0-9]+)+`$/;

/** A refusal's body without the machine codes main keeps after each plain
 *  sentence. Inline code inside a sentence stays; a line that is only a
 *  code is kept as it is (nothing else would say why). Pure. */
export function withoutReasonCodes(body: string): string {
  return body.split('\n').map((line) => {
    const tail = TRAILING_REASON_CODES.exec(line);
    if (!tail) return line;
    const codes = tail[0].trim().split(/\s+/);
    if (!codes.every((c) => REASON_CODE_SHAPE.test(c))) return line;
    const plain = line.slice(0, tail.index).trimEnd();
    return /[\p{L}\p{N}]/u.test(plain.replace(/^\s*[-*]\s*/, '')) ? plain : line;
  }).join('\n');
}

/** Text with a bot's legacy role tag after its name removed ("Wmux Dev
 *  (lead)" → "Wmux Dev"): bots are named, roles are internal. Only after a
 *  name in `names`. Pure. */
export function withoutRoleTags(text: string, names: readonly string[]): string {
  let out = text;
  for (const name of names) {
    const n = name.trim();
    if (!n) continue;
    const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(${escaped}) \\((?:${BOT_ROLES.join('|')})\\)`, 'g'), '$1');
  }
  return out;
}

/** What an internal id stands for, when the renderer knows (null: it does
 *  not, and the id is left as it is). */
export interface IdLabels {
  /** A task's title, by task id. */
  taskTitle?: (taskId: string) => string | null | undefined;
  /** An approval request's label ("PR #2 approval"), by request id. */
  approval?: (requestId: string) => string | null | undefined;
}

const TASK_ID = String.raw`(?:task:)?(wtask-[a-z0-9]+-[a-z0-9]+)`;
const APPROVAL_ID = String.raw`(apr-[A-Za-z0-9_-]{8,32})`;
const NUMBERED_THREAD = String.raw`(pr|issue):(?:github\.com/)?[\w.-]+/[\w.-]+#(\d+)`;
/** Inline code as the room's markdown renders it (BrainMarkdown.tsx). */
const INLINE_CODE = /(`[^`\n]+`)/;

/** Bot text with the internal ids it names shown as what they stand for: a
 *  task id as the task's title, an approval id as its label, a PR or issue
 *  thread id as "PR #N" / "issue #N". Only ids that resolve change; an id
 *  that is a whole inline code span loses the backticks with it; any other
 *  inline code and fenced code blocks stay as written — code as the room's
 *  markdown renders it: a fence opens at a line starting with ``` and runs
 *  to the next such line (or the end). Pure. */
export function withoutInternalIds(text: string, labels: IdLabels): string {
  const label = (kind: 'task' | 'approval', id: string): string | null => {
    const v = (kind === 'task' ? labels.taskTitle?.(id) : labels.approval?.(id))?.trim();
    return v || null;
  };
  const swap = (part: string): string => part
    .replace(new RegExp(String.raw`\x60${TASK_ID}\x60|(?<![\w-])${TASK_ID}(?![\w-])`, 'g'), (m, a?: string, b?: string) => label('task', (a ?? b) as string) ?? m)
    .replace(new RegExp(String.raw`\x60${APPROVAL_ID}\x60|(?<![\w-])${APPROVAL_ID}(?![\w-])`, 'g'), (m, a?: string, b?: string) => label('approval', (a ?? b) as string) ?? m)
    .replace(new RegExp(String.raw`\x60${NUMBERED_THREAD}\x60|(?<![\w-])${NUMBERED_THREAD}(?![\w-])`, 'g'), (_m, k1?: string, n1?: string, k2?: string, n2?: string) => `${(k1 ?? k2) === 'pr' ? 'PR' : 'issue'} #${n1 ?? n2}`);
  // Inline code is code unless it is just the id.
  const onlyId = new RegExp(String.raw`^\x60(?:${TASK_ID}|${APPROVAL_ID}|${NUMBERED_THREAD})\x60$`);
  const prose = (part: string): string => part.split(INLINE_CODE).map((p, i) => (i % 2 === 0 || onlyId.test(p) ? swap(p) : p)).join('');
  let fence = 0;
  return text.split('\n').map((line) => {
    if (fence === 0 && fenceOpenLength(line) > 0) {
      fence = fenceOpenLength(line);
      return line;
    }
    if (fence > 0) {
      if (closesFence(line, fence)) fence = 0;
      return line;
    }
    return prose(line);
  }).join('\n');
}

/** The factory system cards this build words in the reader's language
 *  (RoomCard.notice): code → whether its body is worded too (true) or is the
 *  evidence the card carries (a command, an error), kept as written. */
const NOTICE_CODES: ReadonlyMap<string, boolean> = new Map([
  ['worker.paused', true], ['worker.pausedResumable', true], ['worker.idlePausedResumable', true],
  ['worker.openIdlePaused', true], ['worker.openIdlePausedResumable', true],
  ['worker.stopUnconfirmed', true],
  ['worker.stopResolved', true], ['worker.stopResolvedResumable', true],
  ['worker.done', true], ['worker.doneResumable', true],
  ['worker.resumed', true], ['worker.waiting', true],
  ['worker.noReport', true], ['worker.stillNoReport', true],
  ['gate.checked', false], ['gate.passedNotCompleted', false],
  ['gate.passed', false], ['gate.killed', false], ['gate.failed', false], ['gate.stopped', true], ['approval.onCard', false],
  ['gate.skipped', false], ['gate.busy', true], ['gate.noBase', true], ['gate.refused', false],
  ['gate.notRunNoBot', true], ['gate.notRunNoWorktree', true], ['gate.notRunNoBaseRef', true],
  ['research.completed', true], ['research.unverified', true], ['research.notCompleted', false], ['task.merged', true],
  ['budget.exhausted', true], ['budget.held', true], ['bot.usageLimit', false], ['workers.full', true], ['workers.off', true], ['key.ask', true], ['start.ask', true], ['message.ask', true], ['resume.ask', true], ['files.ask', true],
  ['task.done', false], ['task.reported', false], ['task.failed', false], ['task.cancelled', false],
  ['task.apart', false], ['task.apartEmpty', false], ['task.apartWaiting', false], ['task.apartUnknown', false], ['wake.apart', false], ['routine.workersDropped', false],
  ['page.first', false], ['page.unreadable', false], ['page.busy', true], ['page.busyAll', true], ['page.anew', true], ['page.stuck', false], ['page.untold', false], ['page.nothing', false], ['page.added', false],
  ['task.stoppedByOwner', false], ['task.inputRequired', false], ['task.keptFolderCleaned', true],
  ['verify.passed', false], ['verify.killed', false], ['verify.failed', false], ['verify.skipped', false],
  ['verify.busy', true], ['verify.refused', false],
  ['verify.notRunNoBot', true], ['verify.notRunNoWorktree', true], ['verify.notRunNoBaseRef', true],
  ['pr.merged', false], ['pr.closed', false], ['verdict.recorded', false],
  ['handoff.sent', false], ['thread.finished', false], ['thread.stopped', false],
  ['bot.error', false], ['bot.signedOut', false], ['worker.startFailed', false],
  ['skill.archived', true], ['skill.toRead', true],
  ['memory.tidied', false], ['memory.tidyOff', false], ['memory.digest', true],
  ['secret.deleted', true], ['secret.declined', true],
  ['secret.allowed', false], ['secret.refused', false],
  ['command.long', true], ['command.hidden', true], ['command.key', true], ['edit.long', true], ['edit.key', true],
  ['app.connected', false], ['app.declined', false], ['app.declinedKept', false],
  // An app looked up for the owner (main/factory/appAsks.ts).
  ['app.first', false], ['app.looking', false], ['app.answer', false], ['app.cut', false], ['app.notAnswered', false],
  // A routine that reads apps (main/factory/appRoutines.ts).
  ['app.report', false], ['app.reportLate', false], ['app.routineFailed', false],
  ['worker.reportAfterEnd', true],
  // A bot on My Hermes (main/factory/myHermesTurn.ts, myHermesHost.ts).
  ['wake.refused', false], ['turn.unsettled', false],
  // freshRun.ts.
  ['conversation.refused', true],
  // folderChangeModule.ts.
  ['folder.change', true],
  ['folder.changeTrash', true],
]);

/** The notice codes whose title names their subject by a `title` arg, with
 *  an `.untitled` template for a card that has none (a PR with no title
 *  known, a worker card written before it named its task). */
const UNTITLED_NOTICE_CODES: ReadonlySet<string> = new Set([
  'pr.merged', 'pr.closed',
  'worker.paused', 'worker.pausedResumable', 'worker.idlePausedResumable', 'worker.openIdlePaused', 'worker.openIdlePausedResumable',
  'worker.stopUnconfirmed', 'worker.stopResolved', 'worker.stopResolvedResumable', 'worker.done', 'worker.doneResumable', 'worker.resumed',
]);

export { RESUMABLE_NOTICE_CODES };

/** The task a system card offers Resume for: a card saying a stopped
 *  worker can resume (by its notice code), whose task's worker is still
 *  resumable now (`resumable`: an older card for a worker resumed since
 *  offers nothing). Null otherwise. Pure. */
export function cardResumeTaskId(card: Pick<RoomCard, 'actor' | 'notice' | 'refs'>, resumable: (taskId: string) => boolean): string | null {
  if (card.actor.kind !== 'system' || !card.notice || !RESUMABLE_NOTICE_CODES.has(card.notice.code)) return null;
  const taskId = card.refs?.taskId;
  return taskId && resumable(taskId) ? taskId : null;
}

/** The task a system card offers Apply to my checkout for: a task's end
 *  card (reported for review, or done) whose task can be applied now
 *  (`applicable`: a code task of a bot with a repository folder). Null
 *  otherwise. Pure. */
export function cardApplyTaskId(card: Pick<RoomCard, 'actor' | 'notice' | 'refs'>, applicable: (taskId: string) => boolean): string | null {
  if (card.actor.kind !== 'system' || (card.notice?.code !== 'task.reported' && card.notice?.code !== 'task.done')) return null;
  const taskId = card.refs?.taskId;
  return taskId && applicable(taskId) ? taskId : null;
}

const NOTICE_WORDS: Readonly<Record<string, ReadonlySet<string>>> = {
  status: new Set(['completed', 'cancelled', 'failed']),
  by: new Set(['owner', 'bot']),
  where: new Set(['folder', 'newPane']),
  limit: new Set(['turns_hour', 'turns_day', 'concurrent_workers', 'worker_hours_day', 'factory_workers']),
  // The task a resumable worker card is about: a research task has a task
  // folder, not a worktree.
  kind: new Set(['research']),
  // A hop's kind (handoffRouter.ts HandoffKind) on a card to a bot.
  hop: new Set(['dispatch', 'result', 'message', 'refusal', 'answer']),
  verdict: new Set(['pass', 'fail']),
  // Why a worker could not start (botNotices.ts START_FAILURES).
  cause: new Set(['fetch', 'worktree', 'repository', 'promptFile', 'slot', 'pane', 'setupStep', 'setup']),
  // Whose worker slots are full (roomWriter.ts `workers.full`).
  scope: new Set(['bot', 'factory', 'wmux']),
  // Why a wake was not sent to My Hermes (myHermesTurn.ts OwnHermesRefusalCode).
  refusal: new Set(['routineBotWritten', 'routineOutsideDm', 'routineCleanUnknown', 'routineTainted', 'roomDirtyPaused', 'notOwnerMessage', 'outsideDm', 'notAttended', 'roomUnreadable', 'roomDirty']),
};

/** Why wmux moved a task to input_required (roomWriter.ts inputRequiredWhy). */
const INPUT_REQUIRED_WHY: ReadonlySet<string> = new Set(['trustDialog', 'firstRun', 'launchFailed']);

/** Why a gate was skipped (TaskGateRunner.ts GateSkipReason). */
const GATE_SKIP_REASONS: ReadonlySet<string> = new Set(['deps_missing', 'no_gate_command', 'gate_unavailable', 'no_changes']);

/** A notice's clock time in the app's language: the time today, else a
 *  short date and the time. */
export function formatNoticeTime(at: number, now: number = Date.now(), locale: string = getLocale()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date(now).toDateString()
    ? time
    : `${d.toLocaleDateString(locale, { month: 'short', day: 'numeric' })} ${time}`;
}

/** What holds the agent slots on a slot-wait card, in the reader's
 *  language, from the values main sends (agentSlots.ts slotHolderArgs):
 *  bots in a turn, workers by title, then the rest. Null for a card
 *  written before them (its English `holders` stays). */
function slotHoldersText(args: Readonly<Record<string, string | number>>, t: T): string | null {
  const botCount = typeof args.botCount === 'number' ? args.botCount : null;
  const workerCount = typeof args.workerCount === 'number' ? args.workerCount : null;
  if (botCount === null && workerCount === null) return null;
  const names = (v: unknown): string[] => (typeof v === 'string' && v ? v.split('\n') : []);
  const list = (shown: string[], total: number): string => (total > shown.length
    ? t('room.notice.holders.more', { names: shown.join(', '), count: total - shown.length })
    : shown.join(', '));
  const parts: string[] = [];
  if (botCount) parts.push(t(botCount === 1 ? 'room.notice.holders.bot' : 'room.notice.holders.bots', { names: list(names(args.bots), botCount) }));
  if (workerCount) {
    const shown = names(args.workers).map((w) => `"${w}"`);
    parts.push(t(workerCount === 1 ? 'room.notice.holders.worker' : 'room.notice.holders.workers', { names: list(shown, workerCount) }));
  }
  const inUse = typeof args.inUse === 'number' ? args.inUse : 0;
  const rest = inUse - (botCount ?? 0) - (workerCount ?? 0);
  if (rest > 0) parts.push(t(rest === 1 ? 'room.notice.holders.other' : 'room.notice.holders.others', { count: rest }));
  return parts.length > 0 ? parts.join('; ') : t('room.notice.holders.none');
}

/** The title and body keys of a budget notice: which limit, and when the
 *  bot picks up again (a time, else what lifts it). */
function budgetNoticeKeys(code: string, args: Readonly<Record<string, string | number>>): { title: string; body: string } | null {
  const timed = typeof args.until === 'number';
  if (code === 'budget.held') return { title: 'room.notice.budget.held', body: timed ? 'room.notice.budget.held.at' : 'room.notice.budget.held.manual' };
  if (code !== 'budget.exhausted' || args.limit === undefined) return null;
  const turns = args.limit === 'turns_hour' || args.limit === 'turns_day';
  return {
    title: `room.notice.budget.exhausted.${args.limit}`,
    body: timed ? 'room.notice.budget.exhausted.at' : turns ? 'room.notice.budget.exhausted.manual' : 'room.notice.budget.exhausted.workers',
  };
}

/** A system card's words in the reader's language, from its stable code
 *  (RoomCard.notice); null for a card with none or a code this build does
 *  not know (its English title and body are shown). Pure over `t`. */
export function noticeText(card: Pick<RoomCard, 'actor' | 'body' | 'notice'> & Partial<Pick<RoomCard, 'kind'>>, t: T, now: number = Date.now()): { title: string; body: string } | null {
  // Main writes the notice: on its own cards, and on an approval or a question card.
  const notice = card.actor.kind === 'system' || card.kind === 'approval' || card.kind === 'question' ? card.notice : undefined;
  const wordedBody = notice ? NOTICE_CODES.get(notice.code) : undefined;
  if (!notice || wordedBody === undefined) return null;
  const args = notice.args ?? {};
  const vars: Record<string, string | number> = { ...args };
  // A word the template needs, worded too; one this build does not know
  // keeps the card's English.
  for (const [key, known] of Object.entries(NOTICE_WORDS)) {
    if (args[key] === undefined) continue;
    if (!known.has(String(args[key]))) return null;
  }
  if (args.status !== undefined) {
    vars.status = t(`room.notice.status.${args.status}`);
    vars.pane = t(args.status === 'failed' ? 'room.notice.pane.stays' : 'room.notice.pane.closes');
  }
  if (args.by !== undefined) vars.who = t(`room.notice.by.${args.by}`);
  if (args.where !== undefined) vars.place = t(`room.notice.where.${args.where}`);
  if (typeof args.until === 'number') vars.time = formatNoticeTime(args.until, now);
  // Why a gate did not run, worded; a reason this build does not know stays as written.
  if ((notice.code === 'gate.skipped' || notice.code === 'verify.skipped') && typeof args.reason === 'string' && GATE_SKIP_REASONS.has(args.reason)) {
    vars.reason = t(`room.notice.gate.reason.${args.reason}`);
  }
  if (notice.code === 'worker.waiting') {
    const holders = slotHoldersText(args, t);
    if (holders !== null) vars.holders = holders;
  }
  // Why wmux moved a task to input_required, worded (roomWriter inputRequiredWhy).
  if (notice.code === 'task.inputRequired' && typeof args.why === 'string' && INPUT_REQUIRED_WHY.has(args.why)) {
    // A card written before the trust dialog named its agent was Claude Code's.
    if (args.why === 'trustDialog' && vars.agent === undefined) vars.agent = 'Claude Code';
    return { title: t(`room.notice.${notice.code}`, vars), body: t(`room.notice.task.inputRequired.why.${args.why}`, vars) };
  }
  if (args.verdict !== undefined) vars.verdict = t(`room.notice.verdict.${args.verdict}`);
  if (args.cause !== undefined) vars.cause = t(`room.notice.worker.startFailed.cause.${args.cause}`);
  const budget = budgetNoticeKeys(notice.code, args);
  if (budget) return { title: t(budget.title, vars), body: t(budget.body, vars) };
  // Its body sends the phone's reader to the computer, where this is.
  if (/^(key|start|message|resume|files)\.ask$/.test(notice.code)) return { title: t(`room.notice.${notice.code}`, vars), body: t('room.approval.keyUse.once') };
  // The question about a stopped task: main's words, then the output block as it is.
  if (notice.code === 'gate.stopped') {
    const key = 'room.notice.gate.stopped';
    const at = (card.body ?? '').search(/^`{3,}$/m);
    const output = at >= 0 ? `${t(`${key}.output`)}\n${(card.body ?? '').slice(at)}` : args.signedIn === 1 ? t(`${key}.signedIn`) : '';
    const body = t(`${key}.body`, { ...vars, item: typeof args.item === 'number' ? t(`${key}.item`, { item: args.item }) : '' });
    return { title: t(key, vars), body: output ? `${body}\n\n${output}` : body };
  }
  // One title per whose slots are full.
  if (notice.code === 'workers.full') {
    if (args.scope === undefined) return null;
    // Only a held request starts by itself (`held`: 1).
    return { title: t(`room.notice.workers.full.${args.scope}`, vars), body: t(args.held === 1 ? 'room.notice.workers.full.held' : 'room.notice.workers.full.body', vars) };
  }
  // One title per reason a wake was not sent to My Hermes.
  if (notice.code === 'wake.refused') {
    if (args.refusal === undefined) return null;
    return { title: t(`room.notice.wake.refused.${args.refusal}`), body: card.body ?? '' };
  }
  // One title per reason; one this build does not know keeps the card's English.
  if (notice.code === 'app.notAnswered') {
    return APP_NOT_ANSWERED.includes(String(args.why)) ? { title: t(`room.notice.app.notAnswered.${args.why}`, vars), body: '' } : null;
  }
  if (notice.code === 'app.routineFailed') {
    // Its card has the sign-in: "over" is all there is to say.
    const why = args.why === 'sign_in' ? 'room.notice.app.routineFailed.signIn' : `room.notice.app.notAnswered.${args.why}`;
    return { title: t('room.notice.app.routineFailed', vars), body: APP_NOT_ANSWERED.includes(String(args.why)) ? t(why, vars) : (card.body ?? '') };
  }
  // A watched page (main/factory/pageCards.ts); a reason this build does not
  // know stays as written.
  if (notice.code === 'page.unreadable') {
    return { title: t('room.notice.page.unreadable', vars), body: (PAGE_TROUBLES as readonly string[]).includes(String(args.why)) ? t(`room.notice.page.why.${args.why}`) : (card.body ?? '') };
  }
  if (notice.code === 'page.stuck' && (PAGE_STUCK as readonly string[]).includes(String(args.why))) {
    return { title: t('room.notice.page.stuck', vars), body: t(`room.notice.page.stuck.${args.why}`) };
  }
  // The bot's line, then what changed; an older one has the line alone.
  if (notice.code === 'page.nothing' && typeof args.more === 'number') {
    const [line, , ...lines] = (card.body ?? '').split('\n\n');
    return { title: t('room.notice.page.nothing', vars), body: [line, pageChangedLine(args, t), ...lines].join('\n\n') };
  }
  if (notice.code === 'page.untold' && (PAGE_UNTOLD as readonly string[]).includes(String(args.why))) {
    const lines = (card.body ?? '').indexOf('\n\n');
    return { title: t('room.notice.page.untold', vars), body: `${t(`room.notice.page.untold.${args.why}`)} ${pageChangedLine(args, t)}${lines < 0 ? '' : (card.body ?? '').slice(lines)}` };
  }
  if (notice.code === 'page.first' && (PAGE_FIRSTS as readonly string[]).includes(String(args.what))) {
    const lines = (card.body ?? '').indexOf('\n\n');
    return { title: t('room.notice.page.first', vars), body: `${t(`room.notice.page.first.${args.what}`, vars)}${args.cut === 1 ? ` ${t('room.notice.page.first.cut')}` : ''}${lines < 0 ? '' : (card.body ?? '').slice(lines)}` };
  }
  // A hop says what it carried: one template per kind, forwarded by wmux
  // for a coordinator's relay.
  if (notice.code === 'handoff.sent') {
    if (args.hop === undefined) return null;
    // An answer names its question: one main words itself, in the same words.
    const stopped = args.hop === 'answer' ? /^Same failure twice, stopped: (.+)$/.exec(String(args.title)) : null;
    if (stopped) vars.title = t('room.notice.gate.stopped', { title: stopped[1] });
    const hop = t(`room.notice.handoff.${args.hop}`, vars);
    return { title: args.relay ? t('room.notice.handoff.forwarded', { hop }) : hop, body: card.body ?? '' };
  }
  const key = `room.notice.${notice.code}`;
  // A PR closed with no title known says only its number; a worker card
  // written before it named its task says what happened only.
  const titleKey = notice.code === 'approval.onCard' && Number(args.total) > 1 ? `${key}.many`
    : UNTITLED_NOTICE_CODES.has(notice.code) && args.title === undefined ? `${key}.untitled`
    // A no-changes skip names its task (a card written before it did does not).
    : notice.code === 'gate.skipped' && typeof args.title === 'string' ? `${key}.titled`
      // Only what there is: no "0 new".
      : notice.code === 'folder.change' && args.puts === 0 ? `${key}.moves`
        : notice.code === 'folder.change' && args.moves === 0 ? `${key}.puts`
          : notice.code === 'folder.changeTrash' && args.others === 0 ? `${key}.only`
            : key;
  const bodyKey = args.kind === 'research' && (RESUMABLE_NOTICE_CODES.has(notice.code) || notice.code === 'task.keptFolderCleaned') ? `${key}.body.research`
    // A research report with its graded evidence says how much was verified
    // (a card written before the grade has no counts).
    : notice.code === 'research.completed' && typeof args.verified === 'number' && typeof args.total === 'number' && args.total > 0 ? `${key}.body.counted`
      : `${key}.body`;
  return { title: t(titleKey, vars), body: wordedBody ? t(bodyKey, vars) : (card.body ?? '') };
}

/** The notices whose own title is no plain sentence with what the owner needs
 *  (what happened, until when, what to do): their line in a chat, by the args
 *  it names. The title and the body, the phone's words too, stay behind
 *  Details. */
const NOTICE_LINES: ReadonlyMap<string, readonly string[]> = new Map([
  ['conversation.refused', ['bot']],
  ['worker.stopUnconfirmed', ['title']], ['worker.waiting', ['title']],
  ['task.apart', ['title']], ['task.apartEmpty', ['title']], ['task.apartWaiting', ['title']], ['task.apartUnknown', []],
  ['task.asks', ['title']], ['task.notLaunched', ['title']],
  ['wake.apart', ['bot']], ['routine.workersDropped', ['bot']],
  ['budget.turns', ['bot', 'time']], ['budget.hours', ['bot', 'time']], ['budget.heldAt', ['bot', 'time']], ['budget.heldManual', ['bot']],
  ['app.declinedKept', ['app']], ['turn.unsettled', []],
  ['page.first.lines', ['routine', 'count']], ['page.first.part', ['routine']],
  ['page.first.comes', ['routine', 'word']], ['page.first.comesThere', ['routine', 'word']],
  ['page.first.goes', ['routine', 'word']], ['page.first.goesMissing', ['routine', 'word']],
  ['page.unreadable', ['routine', 'reason']],
  ['page.busy', ['routine']], ['page.busyAll', ['bot']], ['page.anew', ['routine']], ['page.nothing', ['routine']], ['page.added', ['line']],
  ['page.stuck.save', ['routine']], ['page.stuck.queue', ['routine']], ['page.stuck.cards', ['routine']], ['page.stuck.other', ['routine']],
  ['page.untold.stopped', ['routine']], ['page.untold.silent', ['routine']],
  ['wake.refused.routineBotWritten', []], ['wake.refused.routineOutsideDm', []], ['wake.refused.routineCleanUnknown', []],
  ['wake.refused.routineTainted', []], ['wake.refused.roomDirtyPaused', []], ['wake.refused.notOwnerMessage', []],
  ['wake.refused.outsideDm', []], ['wake.refused.notAttended', []], ['wake.refused.roomUnreadable', []], ['wake.refused.roomDirty', []],
]);

/** Above the lines that changed on a page. */
function pageChangedLine(args: Readonly<Record<string, string | number>>, t: T): string {
  const more = Number(args.more);
  return (args.pushed === 1 ? `${t('room.notice.page.untold.pushed')} ` : '') + (more > 0 ? t('room.notice.page.untold.changedMore', { count: more }) : t('room.notice.page.untold.changed'));
}

/** Which line of NOTICE_LINES a notice takes: most are its own code. */
function noticeLineKey(code: string, args: Readonly<Record<string, string | number>>): string {
  const timed = typeof args.until === 'number';
  switch (code) {
    case 'budget.exhausted':
      if (!timed) return '';
      return args.limit === 'turns_hour' || args.limit === 'turns_day' ? 'budget.turns' : args.limit === 'worker_hours_day' ? 'budget.hours' : '';
    case 'budget.held': return timed ? 'budget.heldAt' : 'budget.heldManual';
    case 'wake.refused': return `wake.refused.${args.refusal}`;
    case 'page.first': return `page.first.${args.what}`;
    case 'page.stuck': case 'page.untold': return `${code}.${args.why}`;
    case 'task.inputRequired': return args.why === 'launchFailed' ? 'task.notLaunched' : INPUT_REQUIRED_WHY.has(String(args.why)) ? 'task.asks' : '';
    default: return code;
  }
}

/** Why a page cannot be read, as the end of a sentence: the first one of what
 *  its card says. What to do about it is behind Details. */
function pageReason(code: string, why: unknown, t: T): { reason?: string } {
  if (code !== 'page.unreadable' || !(PAGE_TROUBLES as readonly unknown[]).includes(why)) return {};
  const said = t(`room.notice.page.why.${String(why)}`);
  const first = /^.*?(?:。|\.(?=\s|$))/.exec(said)?.[0] ?? said;
  return { reason: first.charAt(0).toLowerCase() + first.slice(1) };
}

/** A notice as the one plain sentence a chat shows (DESIGN.md › Bots ›
 *  Notices), or null: its title is that sentence. Pure over `t`. */
export function noticeLine(card: Pick<RoomCard, 'actor' | 'notice'>, t: T, now: number = Date.now()): string | null {
  const notice = card.actor.kind === 'system' ? card.notice : undefined;
  if (!notice) return null;
  const args = notice.args ?? {};
  const key = noticeLineKey(notice.code, args);
  const vars: Record<string, string | number> = { ...args, ...(typeof args.until === 'number' ? { time: formatNoticeTime(args.until, now) } : {}), ...pageReason(notice.code, args.why, t) };
  // A card written before it named its subject keeps its title.
  return NOTICE_LINES.get(key)?.every((name) => vars[name] !== undefined) ? t(`botsPage.notice.${key}`, vars) : null;
}

const SKILL_CARD_LINE_KEYS: ReadonlyMap<string, string> = new Map(Object.entries(SKILL_CARD_LINES).map(([key, line]) => [line, `room.approval.skill.${key}`]));

/** A skill's approval card with wmux's own words (its title and the lines
 *  outside the blocks) in the app's language; the skill's text, the owner's
 *  message and the bot's line stay as written. Null for any other card, and
 *  a sentence this build does not know stays too. Pure over `t`. */
export function skillCardText(card: Pick<RoomCard, 'kind' | 'title' | 'body'>, t: T): { title: string; body: string } | null {
  const m = card.kind === 'approval' ? /^(Add|Update) the skill (\S+) (\S+)\?$/.exec(card.title) : null;
  if (!m) return null;
  let fence = 0;
  const lines = (card.body ?? '').split('\n').map((line, i) => {
    if (fence > 0) {
      if (closesFence(line, fence)) fence = 0;
      return line;
    }
    fence = fenceOpenLength(line);
    if (fence > 0) return line;
    const key = SKILL_CARD_LINE_KEYS.get(line);
    if (key) return t(key);
    if (i > 0) return line;
    const file = /^This skill came with the file "([^"]*)" you added\. Nothing loads until you approve it\.$/.exec(line);
    if (file) return t('room.approval.skill.file', { file: file[1] });
    const app = /^This skill came from your (.+) bot on this computer\. Nothing loads until you approve it\.$/.exec(line);
    if (app) return t('room.approval.skill.app', { app: app[1] });
    return askedLine(line, t);
  });
  return { title: t(m[1] === 'Add' ? 'room.approval.skill.addTitle' : 'room.approval.skill.updateTitle', { skill: m[2], version: m[3] }), body: lines.join('\n') };
}

const MEMORY_CARD_KEYS: ReadonlyMap<string, string> = new Map([
  ...Object.entries(MEMORY_CARD_WORDS).map(([key, line]): [string, string] => [line, `room.approval.memory.${key}`]),
  ['Save this routine?', 'room.approval.why.routineTitle'],
  ...Object.entries(PAGE_CARD_WORDS).map(([key, line]): [string, string] => [line, `room.approval.page.${key}`]),
]);

/** Why main asks, on a card the owner's own message led to
 *  (main/factory/approvals.ts proposeOwnerAsked). */
export const ASKED_WHY: ReadonlyMap<string, string> = new Map([
  ['Keep this in my notes, as you asked.', 'room.approval.why.notes'],
  ['Set up this routine you asked for.', 'room.approval.why.routine'],
  ['Remember this about you, for every bot.', 'room.approval.why.profile'],
  ['Remember this about someone you mentioned, for every bot.', 'room.approval.why.people'],
  ['Learn this skill, as you asked.', 'room.approval.why.skill'],
]);

/** A card's first line, "<bot> asks: <why>", in the app's language: a why of
 *  the bot's own stays as it wrote it (`own`: this card's always is). */
function askedLine(line: string, t: T, own = false): string {
  const at = line.indexOf(' asks: ');
  if (at <= 0) return line;
  const why = line.slice(at + ' asks: '.length);
  const key = own ? undefined : ASKED_WHY.get(why);
  return t('room.approval.skill.asks', { name: line.slice(0, at), reason: key ? t(key) : why });
}

/** wmux's own line on a routine's approval card (main/factory/approvals.ts
 *  routineCardLines) in the app's language, or null. */
function routineAskLine(line: string, t: T): string | null {
  const key = (k: string, vars?: Record<string, string | number>): string => t(`room.approval.routine.${k}`, vars);
  if (line === 'Prompt:') return key('prompt');
  if (line === 'Title:') return key('title');
  const schedule = /^(Schedule:|Looked at) (.+?)(?: \((\S+) time\))?; (?:(from now on)|next run (\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)|first run (\d+) (min|h) after you approve)$/.exec(line);
  if (schedule) {
    const [, start, label, zone, now, y, mo, d, h, mi, first, unit] = schedule;
    const said = routineScheduleLine(label, t);
    if (said === null) return null;
    const when = `${said}${zone ? ` ${key('zone', { zone })}` : ''}`;
    return key(start === 'Looked at' ? 'looked' : 'schedule', { when, next: now ? key('fromNow') : y ? key('nextRun', { when: formatWhen(new Date(+y, +mo - 1, +d, +h, +mi).getTime()) }) : key(unit === 'h' ? 'firstRunHours' : 'firstRunMinutes', { count: Number(first) }) });
  }
  const approve = /^Approve to save this routine; Deny drops it\. (?:Each run wakes (.+) afresh with this prompt\.|At each run wmux looks the prompt up in the apps and brings you the answer; (.+) does not see it\.)$/.exec(line);
  if (approve) return approve[1] ? key('approve', { name: approve[1] }) : key('approveApps', { name: approve[2] });
  const runs = /^Runs in: (?:your 1:1 with (.+)|(.+))$/.exec(line);
  if (runs) return key('runsIn', { thread: runs[1] ? key('oneToOne', { name: runs[1] }) : runs[2] === 'General' ? t('room.thread.general') : runs[2] });
  const quiet = /^Quiet hours: (\d\d:\d\d)–(\d\d:\d\d) \((new files wait|the page is not|runs inside)/.exec(line);
  if (quiet) return key(quiet[3] === 'new files wait' ? 'quietFiles' : quiet[3] === 'the page is not' ? 'quietPage' : 'quiet', { from: quiet[1], to: quiet[2] });
  const apps = /^Reads: (.+)$/.exec(line);
  if (apps) return t('room.routine.card.reads', { apps: apps[1] });
  if (line.startsWith(ROUTINE_FILES_MAY)) return t('schedules.newFiles.may');
  return line.startsWith(ROUTINE_PAGE_MAY) ? t('schedules.routines.pageMay') : null;
}

/** wmux's own line on such a card in the app's language, or null. What Approve
 *  does and who reads the entry are two sentences of one line. */
function savingLine(line: string, t: T): string | null {
  if (line === SKILL_CARD_LINES.signedIn || line === SKILL_CARD_LINES.yourAsk || line === SKILL_CARD_LINES.ownerAsked || line === SKILL_CARD_LINES.address || line === SKILL_CARD_LINES.addressPasted || line === SKILL_CARD_LINES.message) return t(SKILL_CARD_LINE_KEYS.get(line) ?? '');
  const cut = line.startsWith('Approve to ') ? line.indexOf('. ') + 1 : 0;
  const keys = (cut > 0 ? [line.slice(0, cut), line.slice(cut + 1)] : [line]).map((s) => MEMORY_CARD_KEYS.get(s));
  return keys.every((k) => k !== undefined) ? keys.map((k) => t(k as string)).join(' ') : null;
}

/** An approval card that saves something (a note, the owner's profile, a
 *  routine) with wmux's own words, title and reason, in the app's language;
 *  the rest stays as written. Null when it holds none. Pure over `t`. */
export function savingCardText(card: Pick<RoomCard, 'kind' | 'title' | 'body'>, t: T): { title: string; body: string } | null {
  const routine = card.title === 'Save this routine?';
  if (card.kind !== 'approval' || !card.body?.split('\n').some((l) => ((routine ? routineAskLine(l, t) : null) ?? savingLine(l, t)) !== null)) return null;
  let fence = 0;
  const lines = card.body.split('\n').map((line, i) => {
    if (fence > 0) {
      if (closesFence(line, fence)) fence = 0;
      return line;
    }
    fence = fenceOpenLength(line);
    if (fence > 0) return line;
    return (routine ? routineAskLine(line, t) : null) ?? savingLine(line, t) ?? (i === 0 ? askedLine(line, t) : line);
  });
  return { title: savingLine(card.title, t) ?? card.title, body: lines.join('\n') };
}

/** An approval card of an act (a merge, a release, a comment…) with main's
 *  title, "<bot> asks:" and main's own sentences in the app's language, each
 *  only when it is exactly one main writes (approvalWords.ts); the blocks and
 *  the bot's reason stay. A title that is not known leaves the whole card as
 *  it is: null. Pure over `t`. */
export function actCardText(card: Pick<RoomCard, 'kind' | 'title' | 'body'>, t: T): { title: string; body: string } | null {
  const title = card.kind === 'approval' ? approvalTitle(card.title, t) : null;
  if (title === null) return null;
  let fence = 0;
  const lines = (card.body ?? '').split('\n').map((line, i) => {
    if (fence > 0) {
      if (closesFence(line, fence)) fence = 0;
      return line;
    }
    fence = fenceOpenLength(line);
    if (fence > 0) return line;
    return i === 0 ? askedLine(line, t, true) : approvalLine(line, t) ?? line;
  });
  return { title, body: lines.join('\n') };
}

/** The card of a bot that asks for an app: main's title (botSecret.rpc.ts
 *  requestApp) in the reader's language, the bot's reason as it wrote it. */
export function appCardText(card: Pick<RoomCard, 'kind' | 'title' | 'body'>, t: T): { title: string; body: string } | null {
  const m = card.kind === 'login_request' ? /^Connect (.+)$/.exec(card.title) : null;
  return m ? { title: t('appRequest.card', { app: m[1] }), body: card.body ?? '' } : null;
}

/** A card main words itself, in the reader's language; null for any other. An
 *  act's comes before the ones known by a line of their body: the text it
 *  publishes may hold such a line. */
export function wordedCard(card: Pick<RoomCard, 'kind' | 'title' | 'body' | 'actor' | 'notice'>, t: T): { title: string; body: string } | null {
  return noticeText(card, t) ?? actCardText(card, t) ?? skillCardText(card, t) ?? savingCardText(card, t) ?? appCardText(card, t) ?? routineCardText(card, t);
}

/** A card's title and body as the owner reads them: a factory system card
 *  in the reader's language (`t`, noticeText; a skill's approval card's own
 *  words too), a routine's schedule (not the
 *  bot's own instructions), a refusal's plain sentences (not their codes), no
 *  role tag after a bot's name in what main wrote, and in a bot's own words
 *  the ids it cites shown as what they stand for (`labels`). Pure. */
export function ownerCardText(card: Pick<RoomCard, 'kind' | 'title' | 'body' | 'actor' | 'notice'>, botNames: readonly string[], labels?: IdLabels, t?: T): { title: string; body: string } {
  const worded = t ? wordedCard(card, t) : null;
  let title = worded?.title ?? card.title;
  let body = (worded?.body ?? card.body ?? '').trim();
  if (card.kind === 'routine') body = routineCardBody(body);
  if (card.kind === 'refusal') body = withoutReasonCodes(body);
  if (card.actor.kind === 'system') {
    title = withoutRoleTags(title, botNames);
    body = withoutRoleTags(body, botNames);
  }
  if (card.actor.kind === 'bot' && labels) {
    title = withoutInternalIds(title, labels);
    body = withoutInternalIds(body, labels);
  }
  return { title, body };
}

/** A card's title and body shown once: a body that repeats its title, or
 *  starts with it (a bot's turn text whose first line became the title, or
 *  whose start was cut into the title, mid-word and maybe with a trailing
 *  "…" or "..."), is the whole text, shown alone; any other body is kept.
 *  Compared after trimming, with runs of white space as one. Pure. */
export function onceText(title: string, body: string): { title: string; body: string } {
  const norm = (v: string) => v.replace(/\s+/g, ' ').trim();
  const head = norm(norm(title).replace(/(…|\.\.\.)$/, ''));
  if (!head || !body.trim()) return { title, body };
  return norm(body).startsWith(head) ? { title: body.trim(), body: '' } : { title, body };
}

export function roleLabel(role: BotRole, t: T): string {
  return t(`room.role.${role}`);
}

/** A template's name (shared/bot.ts BotTemplate). */
export function templateLabel(template: BotTemplate, t: T): string {
  return t(`room.template.${template}`);
}

/** What a bot is shown as: its template's name (a profile from before
 *  templates: the one its role maps to). */
export function botKindLabel(bot: { role: BotRole; template?: BotTemplate }, t: T): string {
  return templateLabel(botTemplate(bot), t);
}

/** A card author as main's bot store knows it (room.handler.ts RoomActor):
 *  a removed bot keeps its name, marked `removed`. */
export interface RoomActorView { role: BotRole; name?: string; removed?: boolean; avatar?: string; hue?: number }

/** Who wrote a card: the bot's name from the bot runtime, else the name
 *  main's bot store keeps (a removed bot's marked so), else its role, else
 *  "Bot". */
export function actorLabel(
  actor: Party,
  t: T,
  bots: readonly FactoryBotRow[],
  actors: Readonly<Record<string, RoomActorView>> = {},
): string {
  if (actor.kind === 'human') return t('room.actor.you');
  if (actor.kind === 'system') return t('room.actor.system');
  const row = bots.find((b) => b.bot.id === actor.botId);
  if (row) return row.bot.name;
  const known = actors[actor.botId];
  if (!known) return t('room.actor.bot');
  const name = known.name?.trim();
  if (!name) return roleLabel(known.role, t);
  return known.removed ? t('room.actor.removed', { name }) : name;
}

export function kindLabel(kind: CardKind, t: T): string {
  return t(`room.kind.${kind}`);
}

/** The state word a card shows, and its tone. Colour is on this word (or
 *  glyph) only: a failed verdict or a refusal is red, an exhausted budget
 *  is the caution yellow, a merge or a finished task is a green check, and
 *  everything else is neutral. */
export type CardTone =
  | { word: 'pass' | 'fail'; tone: 'neutral' | 'danger' }
  | { word: 'done'; tone: 'success' | 'neutral' }
  | null;

export function cardTone(card: Pick<RoomCard, 'kind' | 'title' | 'closes'>): CardTone {
  if (card.kind === 'verdict' || (card.kind === 'fact' && /^Verdict\b/.test(card.title))) {
    const m = /\b(pass|fail)(?:ed)?\b/i.exec(card.title);
    if (m) {
      const word = m[1].toLowerCase() as 'pass' | 'fail';
      return { word, tone: word === 'fail' ? 'danger' : 'neutral' };
    }
    return null;
  }
  if (card.closes) {
    const success = /^Merged #|^PR #\d+ merged|^Task done/.test(card.title);
    return { word: 'done', tone: success ? 'success' : 'neutral' };
  }
  return null;
}

/** Clock time today, else a short date, in the app's language. */
export function formatCardTime(at: number, now: number = Date.now(), locale: string = getLocale()): string {
  if (!Number.isFinite(at) || at <= 0) return '';
  const d = new Date(at);
  const n = new Date(now);
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay
    ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
}

/** The first line of a message, as a card title (≤ 200 characters). */
export function messageTitle(text: string): string {
  const first = text.trim().split('\n')[0]?.trim() ?? '';
  return first.length > 200 ? `${first.slice(0, 199)}…` : first;
}

/** Workspace ids as a plan names them: main writes each item as
 *  "— workspace `<id>`, size S" (and the notes may name an id too). One
 *  pattern, so a name put in is never read again as an id. */
const PLAN_WORKSPACE_RE = /\bworkspace `([A-Za-z0-9._-]{1,80})`|`?\b(ws-[A-Za-z0-9-]{4,80})\b`?/g;

/** A plan's text with every workspace id it names replaced by that
 *  workspace's name, or "a workspace" when it is not one here: the owner
 *  never reads a raw id. Pure. */
export function planTextWithNames(text: string, workspaceName: (id: string) => string | null, t: T): string {
  return text.replace(PLAN_WORKSPACE_RE, (_m, item: string | undefined, bare: string | undefined) => {
    const id = item ?? bare ?? '';
    return workspaceName(id) ?? t('room.plan.someWorkspace');
  });
}

/** The thread most recently written of a kind (`plan:` / `report:`). */
export function latestThreadOf(threads: readonly ThreadSummary[], prefix: 'plan:' | 'report:'): ThreadSummary | null {
  let best: ThreadSummary | null = null;
  for (const th of threads) if (th.threadId.startsWith(prefix) && (!best || th.lastSeq > best.lastSeq)) best = th;
  return best;
}
