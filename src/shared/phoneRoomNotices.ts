// ─── Room card notice codes for the phone ─────────────────────────────────
//
// A factory system card carries a stable code and its values
// (RoomCard.notice, shared/room.ts), so the reader's language words it; its
// `title` and `body` stay the English text. The phone receives a card's
// notice only for a code listed here, with only the args listed for that
// code, each of the listed type (phoneRooms.ts parsePhoneRoomCard). Every
// code is published in docs/phone-client-contract.md ("Room card notice
// codes"), and a unit test keeps this table, that section and the desktop's
// English templates (renderer/i18n/locales/en.ts `room.notice.*`) in step:
// a code the desktop words but this table lacks fails it.

import { PAGE_FIRSTS, PAGE_TROUBLES, PAGE_STUCK, PAGE_UNTOLD } from './botRoutine';

export type PhoneNoticeArgType = 'string' | 'number';

export interface PhoneNoticeCode {
  /** The values the words need, by name. Any other arg is dropped. */
  args: Readonly<Record<string, PhoneNoticeArgType>>;
  /** The desktop's English title template(s) for the code (en.ts keys): one,
   *  or one per variant (a hop's kind, a budget's limit, a PR with no title). */
  titles: readonly string[];
  /** The other en.ts keys the desktop words the card with: its body, and the
   *  words an arg's value is shown as. */
  more?: readonly string[];
}

/** The notice codes that tell the owner a stopped worker can resume (the
 *  desktop's card Resume, and the phone card's `resumable`). */
export const RESUMABLE_NOTICE_CODES: ReadonlySet<string> = new Set(['worker.pausedResumable', 'worker.idlePausedResumable', 'worker.openIdlePausedResumable', 'worker.stopResolvedResumable', 'worker.doneResumable']);

/** The longest string arg the phone receives (a task title, a gate's error,
 *  the slot holders). */
export const PHONE_NOTICE_ARG_MAX = 500;

const STATUS = ['room.notice.status.completed', 'room.notice.status.cancelled', 'room.notice.status.failed', 'room.notice.pane.closes', 'room.notice.pane.stays'];
const GATE_REASONS = ['room.notice.gate.reason.gate_unavailable', 'room.notice.gate.reason.no_gate_command', 'room.notice.gate.reason.deps_missing', 'room.notice.gate.reason.no_changes'];
const HOLDERS = [
  'room.notice.holders.bot', 'room.notice.holders.bots', 'room.notice.holders.worker', 'room.notice.holders.workers',
  'room.notice.holders.other', 'room.notice.holders.others', 'room.notice.holders.more', 'room.notice.holders.none',
];
const START_CAUSES = ['fetch', 'worktree', 'repository', 'promptFile', 'slot', 'pane', 'setupStep', 'setup'].map((c) => `room.notice.worker.startFailed.cause.${c}`);
const OWN_HERMES_REFUSALS = ['routineBotWritten', 'routineOutsideDm', 'routineCleanUnknown', 'routineTainted', 'roomDirtyPaused', 'notOwnerMessage', 'outsideDm', 'notAttended', 'roomUnreadable', 'roomDirty'];
const BUDGET_LIMITS = ['turns_hour', 'turns_day', 'concurrent_workers', 'worker_hours_day', 'factory_workers'].map((l) => `room.notice.budget.exhausted.${l}`);

const k = (code: string): string => `room.notice.${code}`;
/** A code worded by its title alone (its body is the card's evidence). */
const titled = (code: string, args: PhoneNoticeCode['args'] = {}, more?: readonly string[]): PhoneNoticeCode => ({ args, titles: [k(code)], ...(more ? { more } : {}) });
/** A code whose body is worded too. */
const bodied = (code: string, args: PhoneNoticeCode['args'] = {}, more: readonly string[] = []): PhoneNoticeCode => ({ args, titles: [k(code)], more: [`${k(code)}.body`, ...more] });
/** A worker card that names its task by `title`; its second title is for a
 *  card with none (written before worker cards named their task). */
const taskNamed = (code: string, args: PhoneNoticeCode['args'] = {}, more: readonly string[] = []): PhoneNoticeCode => ({
  args: { title: 'string', ...args }, titles: [k(code), `${k(code)}.untitled`], more: [`${k(code)}.body`, ...more],
});

/** Why a question to an app has no answer (the notice `app.notAnswered`,
 *  main/factory/appAsks.ts): `quit`, wmux ended meanwhile. */
export const APP_NOT_ANSWERED: readonly string[] = ['busy', 'no_app', 'locked', 'sign_in', 'no_tools', 'unavailable', 'stopped', 'timeout', 'no_answer', 'no_claude', 'quit', 'budget'];

/** Every notice code the factory writes, as the phone may receive it. */
export const PHONE_ROOM_NOTICE_CODES: Readonly<Record<string, PhoneNoticeCode>> = {
  // A worker's lifecycle (workerReclaim.ts, workerLifecycleHost.ts, workerReportNudge.ts, botNotices.ts).
  'worker.paused': taskNamed('worker.paused'),
  'worker.pausedResumable': taskNamed('worker.pausedResumable', { kind: 'string' }, [`${k('worker.pausedResumable')}.body.research`]),
  'worker.idlePausedResumable': taskNamed('worker.idlePausedResumable', { kind: 'string' }, [`${k('worker.idlePausedResumable')}.body.research`]),
  'worker.openIdlePaused': taskNamed('worker.openIdlePaused'),
  'worker.openIdlePausedResumable': taskNamed('worker.openIdlePausedResumable', { kind: 'string' }, [`${k('worker.openIdlePausedResumable')}.body.research`]),
  'worker.stopUnconfirmed': taskNamed('worker.stopUnconfirmed'),
  'worker.stopResolved': taskNamed('worker.stopResolved'),
  'worker.stopResolvedResumable': taskNamed('worker.stopResolvedResumable', { kind: 'string' }, [`${k('worker.stopResolvedResumable')}.body.research`]),
  'worker.done': taskNamed('worker.done', { status: 'string' }, STATUS),
  'worker.doneResumable': taskNamed('worker.doneResumable', { status: 'string', kind: 'string' }, [`${k('worker.doneResumable')}.body.research`, ...STATUS]),
  'worker.resumed': taskNamed('worker.resumed', { by: 'string', where: 'string' }, ['room.notice.by.owner', 'room.notice.by.bot', 'room.notice.where.folder', 'room.notice.where.newPane']),
  'worker.waiting': bodied('worker.waiting', {
    title: 'string', inUse: 'number', cap: 'number', holders: 'string', bots: 'string', botCount: 'number', workers: 'string', workerCount: 'number',
  }, HOLDERS),
  'worker.noReport': bodied('worker.noReport'),
  'worker.stillNoReport': bodied('worker.stillNoReport'),
  'worker.startFailed': titled('worker.startFailed', { title: 'string', cause: 'string' }, START_CAUSES),
  'worker.reportAfterEnd': bodied('worker.reportAfterEnd', { title: 'string' }),
  // The task gate (taskGate.ts).
  'gate.checked': titled('gate.checked'),
  'gate.passedNotCompleted': titled('gate.passedNotCompleted'),
  'gate.passed': titled('gate.passed'),
  'gate.killed': titled('gate.killed'),
  'gate.failed': titled('gate.failed', { exit: 'number' }),
  'gate.skipped': { args: { reason: 'string', title: 'string' }, titles: [k('gate.skipped'), `${k('gate.skipped')}.titled`], more: GATE_REASONS },
  // The owner's question about a task whose gate failed the same way twice
  // (gateStop.ts), on a `question` card of its bot.
  'gate.stopped': bodied('gate.stopped', { title: 'string', command: 'string', times: 'number', exit: 'number', item: 'number', signedIn: 'number' }, ['item', 'output', 'signedIn', 'again'].map((w) => `${k('gate.stopped')}.${w}`)),
  'gate.busy': bodied('gate.busy'),
  'gate.noBase': bodied('gate.noBase', { detail: 'string' }),
  'gate.refused': titled('gate.refused'),
  'gate.notRunNoBot': bodied('gate.notRunNoBot'),
  'gate.notRunNoWorktree': bodied('gate.notRunNoWorktree'),
  'gate.notRunNoBaseRef': bodied('gate.notRunNoBaseRef'),
  'research.completed': bodied('research.completed', { verified: 'number', total: 'number' }, ['room.notice.research.completed.body.counted']),
  'research.unverified': bodied('research.unverified', { verified: 'number', total: 'number' }),
  'research.notCompleted': titled('research.notCompleted'),
  // A task its merged pull request ended (taskGate.ts).
  'task.merged': bodied('task.merged', { pr: 'number' }),
  // The verify gate (verifyPreset.ts); a skip's reason is worded as the task gate's.
  'verify.passed': titled('verify.passed'),
  'verify.killed': titled('verify.killed'),
  'verify.failed': titled('verify.failed', { exit: 'number' }),
  'verify.skipped': titled('verify.skipped', { reason: 'string' }),
  'verify.busy': bodied('verify.busy'),
  'verify.refused': titled('verify.refused'),
  'verify.notRunNoBot': bodied('verify.notRunNoBot'),
  'verify.notRunNoWorktree': bodied('verify.notRunNoWorktree'),
  'verify.notRunNoBaseRef': bodied('verify.notRunNoBaseRef'),
  // A bot's budget and errors (roomWriter.ts); `until` is a time in epoch ms.
  'budget.exhausted': {
    args: { bot: 'string', limit: 'string', until: 'number' },
    titles: BUDGET_LIMITS,
    more: ['room.notice.budget.exhausted.at', 'room.notice.budget.exhausted.manual', 'room.notice.budget.exhausted.workers'],
  },
  // A fan-out waiting for a worker slot, the bot's own, the factory's or
  // wmux's live fan-out cap (roomWriter.ts); `held`: 1 when the request is
  // held and starts by itself.
  'workers.full': {
    args: { bot: 'string', scope: 'string', inUse: 'number', cap: 'number', held: 'number' },
    titles: ['room.notice.workers.full.bot', 'room.notice.workers.full.factory', 'room.notice.workers.full.wmux'],
    more: ['room.notice.workers.full.body', 'room.notice.workers.full.held'],
  },
  // A fan-out of a bot with no worker slots at all (the first run's): nothing
  // started and nothing waits (roomWriter.ts).
  'workers.off': bodied('workers.off', { bot: 'string' }),
  // A bot's task needs keys the owner is asked about first (approvals.ts);
  // on an `approval` card, answered on the computer.
  'key.ask': bodied('key.ask', { bot: 'string', keys: 'string' }),
  // The same card for a bot whose conversation read outside text and the
  // owner's connected folders.
  'start.ask': bodied('start.ask', { bot: 'string' }),
  'message.ask': bodied('message.ask', { bot: 'string' }),
  'resume.ask': bodied('resume.ask', { bot: 'string' }),
  // A bot's message adds files to a task whose list the owner read.
  'files.ask': bodied('files.ask', { bot: 'string' }),
  // The owner's typed words reached a request that is approved on its card only
  // (approvals.ts); the card answers the first one's (`replyTo`).
  'approval.onCard': { args: { count: 'number', total: 'number' }, titles: [k('approval.onCard'), `${k('approval.onCard')}.many`] },
  'budget.held': titled('budget.held', { bot: 'string', until: 'number' }, ['room.notice.budget.held.at', 'room.notice.budget.held.manual']),
  'bot.usageLimit': titled('bot.usageLimit', { bot: 'string', until: 'number' }),
  'bot.error': titled('bot.error', { bot: 'string' }),
  // A change a bot proposes in connected folders (folderChangeModule.ts).
  'folder.change': bodied('folder.change', { bot: 'string', puts: 'number', moves: 'number' }, [`${k('folder.change')}.moves`, `${k('folder.change')}.puts`]),
  'folder.changeTrash': bodied('folder.changeTrash', { bot: 'string', trash: 'number', others: 'number' }, [`${k('folder.changeTrash')}.only`]),
  'conversation.refused': bodied('conversation.refused', { bot: 'string' }),
  'bot.signedOut': titled('bot.signedOut', { bot: 'string' }),
  // A task's end (roomWriter.ts).
  'task.done': titled('task.done', { title: 'string' }),
  'task.reported': titled('task.reported', { title: 'string' }),
  // What a bot that goes to the web by itself is not given (webApart.ts): the
  // report of a task that used a signed-in connection is the card's body.
  'task.apart': titled('task.apart', { title: 'string' }),
  'task.apartEmpty': titled('task.apartEmpty', { title: 'string' }),
  'task.apartWaiting': titled('task.apartWaiting', { title: 'string' }),
  'task.apartUnknown': titled('task.apartUnknown'),
  'wake.apart': titled('wake.apart', { bot: 'string' }),
  // Workers that waited for a slot, of a routine paused or removed since (routineRuns.ts).
  'routine.workersDropped': titled('routine.workersDropped', { bot: 'string' }),
  // A page a routine watches (pageCards.ts): what its first look remembers (its
  // lines follow in the body), why it cannot be read, and how the watch stands.
  'page.first': titled('page.first', { routine: 'string', what: 'string', count: 'number', word: 'string', cut: 'number' }, [...PAGE_FIRSTS, 'cut'].map((w) => `room.notice.page.first.${w}`)),
  'page.unreadable': titled('page.unreadable', { routine: 'string', why: 'string' }, PAGE_TROUBLES.map((w) => `room.notice.page.why.${w}`)),
  'page.busy': bodied('page.busy', { routine: 'string' }),
  'page.busyAll': bodied('page.busyAll', { bot: 'string' }),
  'page.anew': bodied('page.anew', { routine: 'string' }),
  // In this change the bot found nothing for the owner; its line and what changed are the body.
  'page.nothing': titled('page.nothing', { routine: 'string', more: 'number', pushed: 'number' }, ['changed', 'changedMore', 'pushed'].map((w) => `room.notice.page.untold.${w}`)),
  // What it wrote after its report, whole in the body.
  'page.added': titled('page.added', { routine: 'string', line: 'string' }),
  'page.stuck': titled('page.stuck', { routine: 'string', why: 'string' }, PAGE_STUCK.map((w) => `room.notice.page.stuck.${w}`)),
  'page.untold': titled('page.untold', { routine: 'string', why: 'string', more: 'number', pushed: 'number' }, [...PAGE_UNTOLD, 'changed', 'changedMore', 'pushed'].map((w) => `room.notice.page.untold.${w}`)),
  'task.failed': titled('task.failed', { title: 'string' }),
  'task.cancelled': titled('task.cancelled', { title: 'string' }),
  'task.stoppedByOwner': titled('task.stoppedByOwner', { title: 'string' }),
  // A folder a stop kept, removed after 7 days with no changes (taskFolderCleanup.ts).
  'task.keptFolderCleaned': bodied('task.keptFolderCleaned', { title: 'string', days: 'number', kind: 'string' }, [`${k('task.keptFolderCleaned')}.body.research`]),
  // `agent`: with why `trustDialog`, the agent showing the dialog (absent on cards written before: Claude Code).
  'task.inputRequired': titled('task.inputRequired', { title: 'string', why: 'string', agent: 'string' }, ['trustDialog', 'firstRun', 'launchFailed'].map((w) => `room.notice.task.inputRequired.why.${w}`)),
  // Pull requests and verdicts (roomWriter.ts).
  'pr.merged': { args: { pr: 'number', title: 'string' }, titles: [k('pr.merged'), k('pr.merged.untitled')] },
  'pr.closed': { args: { pr: 'number', title: 'string' }, titles: [k('pr.closed'), k('pr.closed.untitled')] },
  'verdict.recorded': titled('verdict.recorded', { verdict: 'string', pr: 'number', sha: 'string', bot: 'string' }, ['room.notice.verdict.pass', 'room.notice.verdict.fail']),
  // Hops between bots (roomWriter.ts) and a coordinator's thread pointer (handoffRouter.ts).
  'handoff.sent': {
    args: { hop: 'string', to: 'string', title: 'string', relay: 'number' },
    titles: ['dispatch', 'result', 'message', 'refusal', 'answer'].map((h) => `room.notice.handoff.${h}`),
    more: ['room.notice.handoff.forwarded'],
  },
  'thread.finished': titled('thread.finished', { title: 'string' }),
  'thread.stopped': titled('thread.stopped', { title: 'string' }),
  // The owner archived one of a bot's skills (skill.rpc.ts).
  'skill.archived': bodied('skill.archived', { skill: 'string' }),
  // A skill too long for a card waits for the owner on the computer (skill.rpc.ts).
  'skill.toRead': bodied('skill.toRead', { skill: 'string', version: 'string' }),
  'memory.tidied': titled('memory.tidied', { count: 'number' }),
  'memory.tidyOff': titled('memory.tidyOff'),
  // Answered on the computer (main/factory/botMemoryDigestCard.ts).
  'memory.digest': bodied('memory.digest', { count: 'number' }),
  // The owner deleted a key a bot asked for or last used (botSecret.rpc.ts).
  'secret.deleted': bodied('secret.deleted', { name: 'string' }),
  // The owner does not have a key a bot asked for (botSecret.rpc.ts).
  'secret.declined': bodied('secret.declined', { name: 'string' }),
  // The owner let the bot use a stored key it asked for, or did not.
  'secret.allowed': titled('secret.allowed', { name: 'string' }),
  'secret.refused': titled('secret.refused', { name: 'string' }),
  // The owner answered a bot's card for an app (appCards.ts).
  'app.connected': titled('app.connected', { app: 'string', count: 'number' }),
  'app.declined': titled('app.declined', { app: 'string' }),
  'app.declinedKept': titled('app.declinedKept', { app: 'string' }),
  // An app looked up for the owner (appAsks.ts): while it runs, its answer
  // (the body), and why there is none.
  'app.first': titled('app.first', { app: 'string', bot: 'string' }),
  'app.looking': titled('app.looking', { app: 'string' }),
  'app.answer': titled('app.answer', { app: 'string' }),
  'app.cut': titled('app.cut', { app: 'string' }),
  'app.notAnswered': { args: { app: 'string', why: 'string' }, titles: APP_NOT_ANSWERED.map((w) => `room.notice.app.notAnswered.${w}`) },
  // A routine that reads apps (appRoutines.ts): its report (the body), also one
  // that came later than its time, and why there is none (a sentence per `why`).
  'app.report': titled('app.report', { routine: 'string', app: 'string' }),
  'app.reportLate': titled('app.reportLate', { routine: 'string', app: 'string', when: 'string' }),
  'app.routineFailed': titled('app.routineFailed', { routine: 'string', app: 'string', why: 'string' }, ['room.notice.app.routineFailed.signIn', ...APP_NOT_ANSWERED.map((w) => `room.notice.app.notAnswered.${w}`)]),
  // A bot on My Hermes: a wake not sent to it, one title per `refusal`
  // (myHermesTurn.ts), and a cancelled turn that did not end in time (myHermesHost.ts).
  'command.long': bodied('command.long'),
  'command.hidden': bodied('command.hidden'),
  'command.key': bodied('command.key'),
  'edit.long': bodied('edit.long'),
  'edit.key': bodied('edit.key'),
  'wake.refused': { args: { refusal: 'string' }, titles: OWN_HERMES_REFUSALS.map((r) => `room.notice.wake.refused.${r}`) },
  'turn.unsettled': titled('turn.unsettled'),
};
