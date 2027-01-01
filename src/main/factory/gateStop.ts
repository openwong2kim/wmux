// ─── A task whose gate failed the same way twice waits for the owner ───────
//
// After a red gate main wakes the bot, and the bot sends the worker on
// (worker_message, worker_resume). The ledger counts on how many commits in a
// row the failure was the same (daemon/ledger/sameFailure.ts); at the second,
// main asks the owner once for the bot and refuses to send the worker on until
// they answer. Asked first, stopped second: a question that cannot be asked
// stops nothing. The owner's answer, or their own Resume, drops the count.

import type { BotBinding, BotProfile } from '../../shared/bot';
import { withoutHiddenText } from '../../shared/botTextScan';
import type { HandoffStatus } from '../../shared/handoff';
import { taskSignedIn, type LedgerEntry, type LedgerSameFailure } from '../../shared/ledger';
import { redactSecrets } from '../../shared/redactSecrets';
import type { CardMarks, CardNotice } from '../../shared/room';
import { getTaskLedger } from '../deck/taskLedgerHost';
import { getBotDirectory } from './botStore';
import { getBotWorkItemStore, itemOfTask, waitOnStopQuestion, type BotWorkItemStore } from './botWorkItems';
import { getHandoffRouter, type HandoffRouter } from './handoffRouter';
import { redactStoredSecrets } from './secretRedaction';
import { taskGuest, taskTainted } from './wakeTaint';

const STOP_AFTER = 2;
/** The one-press answer beside the text field; the app shows it in its own
 *  language (RoomCard.tsx), the bot gets these words. */
export const TRY_AGAIN = 'Try again';
/** A task that is over waits for no answer. */
const isOver = (row: LedgerEntry | null): boolean => !row || row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled';
const SHOWN_LINES = 20;
const SHOWN_CHARS = 1_500;

export interface GateStopPorts {
  ledger: () => {
    get(id: string): LedgerEntry | null;
    list(filter: { openOnly: true }): LedgerEntry[];
    changeSameFailure(id: string, change: (kept: LedgerSameFailure) => LedgerSameFailure | null | undefined): Promise<boolean>;
  };
  questions: () => Pick<HandoffRouter, 'askAboutStop' | 'closeStopQuestion' | 'get' | 'askedAbout'> | null;
  bot: (botId: string) => Pick<BotProfile, 'id' | 'workspaceId' | 'role'> | null;
  items: () => BotWorkItemStore | null;
  log: (msg: string) => void;
  /** A task was stopped, or its stop lifted: no transition says so. */
  changed?: (botId: string | undefined) => void;
}

let tellChanged: ((botId: string | undefined) => void) | null = null;
/** Hears of each stop and lift (the Bots page reads its tasks again). */
export function onGateStopChanged(fn: (botId: string | undefined) => void): () => void {
  tellChanged = fn;
  return () => { if (tellChanged === fn) tellChanged = null; };
}

const LIVE: GateStopPorts = {
  ledger: () => getTaskLedger(),
  questions: () => getHandoffRouter(),
  bot: (botId) => getBotDirectory()?.get(botId) ?? null,
  items: () => getBotWorkItemStore(),
  log: (msg) => console.warn(msg),
  changed: (botId) => tellChanged?.(botId),
};

/** The end of the gate's output for the owner's card: masked, then cut, in a
 *  fence its own text cannot close. */
function shownTail(tail: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = withoutHiddenText(redactSecrets(redactStoredSecrets(tail.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r\n?/g, '\n'))));
  const text = plain.trimEnd().split('\n').slice(-SHOWN_LINES).join('\n').slice(-SHOWN_CHARS).trim();
  if (!text) return '';
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}\n${text}\n${fence}`;
}

/** The owner's question about a stopped task: its English words and the notice
 *  the app words it from (roomFormat.ts noticeText), which keeps the output
 *  block of the body. `item`: the number alone, as its title may come from
 *  what the bot read since. Pure. */
export function gateStopQuestion(row: LedgerEntry, item: number | null): { title: string; body: string; notice: CardNotice } {
  const name = row.title.replace(/\s+/g, ' ').trim().slice(0, 120) || row.id;
  const g = row.gate;
  const signedIn = taskSignedIn(row) || row.dispatch?.browser?.signedIn === true;
  const tail = signedIn ? '' : shownTail(g?.tail ?? '');
  const command = g?.command ?? 'gate';
  const times = row.sameFailure?.times ?? STOP_AFTER;
  const exit = g?.exitCode ?? 1;
  return {
    title: `Same failure twice, stopped: ${name}`,
    body: [
      `\`${command}\` failed the same way on ${times} commits in a row (exit ${exit}), so the worker of the task "${name}"${item ? ` (work item #${item})` : ''} is not sent on by itself.`,
      'Answer, and the bot may try again. It passes on what you write here.',
      ...(tail ? [`The end of the output:\n${tail}`] : signedIn ? ['The output is not shown: this task is signed in to an app or a site of yours.'] : []),
    ].join('\n\n'),
    notice: { code: 'gate.stopped', args: { title: name, command, times, exit, ...(item ? { item } : {}), ...(signedIn ? { signedIn: 1 } : {}) } },
  };
}

function marksOf(row: LedgerEntry, botId: string): CardMarks | undefined {
  const read = row.dispatch?.readFolders;
  const tainted = taskTainted(row);
  return tainted || read ? { botId, conversation: `task:${row.id}`, ...(tainted ? { tainted: true as const } : {}), ...(read ? { connectedRead: read } : {}) } : undefined;
}

/** A task's gate ran (or the task was taken up again, or the app started): ask
 *  the owner and stop the task when its failure is the same again, and close a
 *  question the row is no longer stopped on. What an earlier call left half
 *  done is finished; where nothing was, nothing is written. Never throws. */
export async function stopOnSameFailure(taskId: string, ports: GateStopPorts = LIVE): Promise<void> {
  try {
    const row = ports.ledger().get(taskId);
    const f = row?.sameFailure;
    const questions = ports.questions();
    if (!row) return;
    if (isOver(row)) {
      await questions?.closeStopQuestion(taskId);
      return;
    }
    const botId = row.dispatch?.origin.botId ?? '';
    if (f?.stopped) {
      if (!questions) return;
      const ask = questions.get(f.askId ?? '');
      if (ask?.status === 'answered') {
        // A quit or a failed write kept the row from saying so. Only a failure
        // since the answer (the ask's last write) counts.
        const lifted = await ports.ledger().changeSameFailure(taskId, ({ key, headSha, at, askId }) => (askId !== ask.id ? undefined : at > ask.updatedAt ? { key, headSha, times: 1, at } : null));
        if (lifted) ports.changed?.(botId);
        return;
      }
      if (ask?.status === 'queued' || ask?.status === 'delivered') {
        await itemWaits(botId, taskId, ask.id, ports);
        return;
      }
      // Stopped with no question open (it closed when the task ended): ask again.
    }
    if (!f || f.times < STOP_AFTER) {
      await questions?.closeStopQuestion(taskId);
      return;
    }
    const profile = ports.bot(botId);
    const bot: BotBinding | null = profile ? { workspaceId: profile.workspaceId, botId: profile.id, role: profile.role } : null;
    const askId = bot && questions ? await questions.askAboutStop(bot, {
      key: `gate-stop:${taskId}:${f.at}${f.askId ? `:${f.askId}` : ''}`, taskId, guest: taskGuest(row) !== false, marks: marksOf(row, bot.botId),
      options: [TRY_AGAIN],
      ...gateStopQuestion(row, itemOfTask(ports.items()?.read(bot.botId) ?? null, taskId)?.n ?? null),
    }) : null;
    if (!bot || !questions || !askId) {
      ports.log(`[factory] task ${taskId} failed the same way ${f.times} times and is not stopped: the owner could not be asked`);
      return;
    }
    // Over while the owner was asked: what closes its question then may have
    // run before there was one.
    if (isOver(ports.ledger().get(taskId))) {
      await questions.closeStopQuestion(taskId, askId);
      return;
    }
    const stopped = await ports.ledger().changeSameFailure(taskId, (kept) => (kept.at === f.at ? { ...kept, stopped: true, askId } : undefined)).catch(() => false);
    if (!stopped) {
      ports.log(`[factory] task ${taskId} is not stopped: its row could not be written`);
      // This question only: a newer failure may have asked its own meanwhile.
      await questions.closeStopQuestion(taskId, askId);
      return;
    }
    ports.changed?.(bot.botId);
    // Answered while the row was written.
    if (questions.get(askId)?.status === 'answered') await liftGateStop(taskId, askId, ports);
    else await itemWaits(bot.botId, taskId, askId, ports);
  } catch (err) {
    ports.log(`[factory] same failure of task ${taskId} not settled: ${String(err)}`);
  }
}

/** The stopped task's work item waits on the question. The store is read only
 *  now: it may come up while the owner is asked (settleGateStops). */
async function itemWaits(botId: string, taskId: string, askId: string, ports: GateStopPorts): Promise<void> {
  const store = ports.items();
  const open = (id: string): boolean => { const s = ports.questions()?.get(id)?.status; return s === 'queued' || s === 'delivered'; };
  if (store) await waitOnStopQuestion(store, botId, taskId, askId, open);
}

/** At start: finish what a quit left half done between a task's row, the
 *  question about its stop and its work item. Called at the end of both the
 *  handoffs' and the work items' start, as either may come last; the earlier
 *  call does what it can. Never throws. */
export async function settleGateStops(ports: GateStopPorts = LIVE): Promise<void> {
  try {
    const stopped = ports.ledger().list({ openOnly: true }).filter((r) => r.sameFailure?.stopped).map((r) => r.id);
    for (const taskId of new Set([...stopped, ...(ports.questions()?.askedAbout() ?? [])])) await stopOnSameFailure(taskId, ports);
  } catch (err) {
    ports.log(`[factory] stopped tasks not settled at start: ${String(err)}`);
  }
}

/** The owner answered `askId`, or (without one) sent the worker on or saw the
 *  task end: the count starts again, also on a row that a quit or a failed
 *  write kept from being stopped on that question. Never throws. */
export async function liftGateStop(taskId: string, askId?: string, ports: GateStopPorts = LIVE): Promise<void> {
  try {
    const lifted = await ports.ledger().changeSameFailure(taskId, (kept) => (askId === undefined || !kept.stopped || kept.askId === askId ? null : undefined));
    if (lifted) ports.changed?.(ports.ledger().get(taskId)?.dispatch?.origin.botId);
    if (askId === undefined) await ports.questions()?.closeStopQuestion(taskId);
  } catch (err) {
    ports.log(`[factory] stop of task ${taskId} not lifted: ${String(err)}`);
  }
}

/** Why a bot may not send this task's worker on now, or null. An answered
 *  question stops nothing, even while its row is still to be written. */
export function gateStopRefusal(
  row: Pick<LedgerEntry, 'sameFailure'> | null | undefined,
  askStatus: (askId: string) => HandoffStatus | undefined = (id) => getHandoffRouter()?.get(id)?.status,
): string | null {
  const f = row?.sameFailure;
  if (!f?.stopped || (f.askId && askStatus(f.askId) === 'answered')) return null;
  return `this task's gate failed the same way on ${f.times} commits in a row, so its worker is not sent on until the owner answers the question wmux asked in the task's thread (or resumes the worker). You are woken with the answer. Do not ask again, and do not start a new task for the same work: that is not the way round it`;
}
