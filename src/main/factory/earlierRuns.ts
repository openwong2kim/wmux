// What a bot already started for an owner message that is sent again
// (freshRun.ts): the turn on it knows nothing of the earlier one, so its
// prompt lists the tasks, routines, requests and handoffs of the earlier
// wakes by id and state (none of the bot's words), and the same fan-out or
// request is not taken a second time. So does a message the owner added to a
// turn that took it in and then failed: that turn's wake is the earlier one.

import type { ApprovalAction } from '../../shared/botApproval';
import type { WakeItem } from '../../shared/wake';
import { getTaskLedger } from '../deck/taskLedgerHost';
import { getApprovalService } from './approvals';
import { getBotFanoutReceipts } from './botFanoutReceipts';
import { getHandoffRouter } from './handoffRouter';
import { getHeldFanouts } from './heldFanouts';
import { humanCardIdOfRun } from './humanMessage';
import { getRoutineStore } from './routines';
import { getSkillReviews } from './skillReviews';
import { currentWakeItem, getWakeQueue } from './wakeQueue';

export interface StartedItem {
  kind: 'task' | 'task start' | 'waiting task start' | 'routine' | 'approval request' | 'question' | 'handoff';
  id: string;
  state: string;
}

type Again = Pick<WakeItem, 'id' | 'botId' | 'enqueuedAt' | 'reason'>;

const sentAgain = (item: Again | null): item is Again => item?.reason.kind === 'human' && (!!item.reason.fresh || !!item.reason.takenBy) && !!item.reason.runId;

/** The bot's earlier wakes on the same owner message, with the wakes that
 *  carried a fan-out held in one of them. Pure. */
export function earlierWakes(wakes: readonly Pick<WakeItem, 'id' | 'botId' | 'reason'>[], item: Again): Set<string> {
  const ids = new Set<string>();
  const runId = item.reason.kind === 'human' ? item.reason.runId : undefined;
  if (!runId) return ids;
  const mine = wakes.filter((w) => w.botId === item.botId && w.id !== item.id);
  for (const w of mine) if (w.reason.kind === 'human' && w.reason.runId === runId) ids.add(w.id);
  if (item.reason.kind === 'human' && item.reason.takenBy) ids.add(item.reason.takenBy);
  for (let size = -1; size !== ids.size;) {
    size = ids.size;
    for (const w of mine) if (w.reason.kind === 'held_fanout' && w.reason.askedBy && ids.has(w.reason.askedBy)) ids.add(w.id);
  }
  return ids;
}

/** What those wakes started, or null when it could not be read. Undefined
 *  for a wake that is no message sent again. */
export function startedBefore(item: WakeItem): StartedItem[] | null | undefined {
  if (!sentAgain(item)) return undefined;
  try {
    const queue = getWakeQueue();
    const receipts = getBotFanoutReceipts();
    const approvals = getApprovalService();
    const routines = getRoutineStore();
    const router = getHandoffRouter();
    if (!queue?.list || !receipts || !approvals || !routines || !router) return null;
    const wakes = earlierWakes(queue.list({ botId: item.botId }), item);
    const runId = item.reason.kind === 'human' ? item.reason.runId : undefined;
    const out: StartedItem[] = [];
    for (const s of receipts.startsOf(item.botId, wakes)) {
      if (!s.tasks) out.push({ kind: 'task start', id: s.key, state: 'its outcome is not known yet' });
      for (const id of s.tasks ?? []) out.push({ kind: 'task', id, state: getTaskLedger().get(id)?.status ?? 'ended' });
    }
    for (const h of getHeldFanouts()?.heldOf(item.botId) ?? []) {
      if (h.askedBy && wakes.has(h.askedBy)) out.push({ kind: 'waiting task start', id: h.id, state: 'starts by itself when a worker slot is free' });
    }
    const asked = approvals.askedIn(item.botId, wakes, humanCardIdOfRun(runId));
    for (const r of asked) out.push({ kind: 'approval request', id: r.requestId, state: `${r.action}, ${r.state}` });
    for (const r of getSkillReviews()?.askedIn(item.botId, wakes) ?? []) out.push({ kind: 'approval request', id: r.id, state: `skill, ${r.state}` });
    for (const r of routines.madeIn(item.botId, wakes, new Set(asked.map((a) => a.requestId)))) out.push({ kind: 'routine', id: r.id, state: r.state });
    // The turn it was added to sent them in its own message's run, after it
    // was queued. A run started by hand names none: not known then.
    const takenBy = item.reason.kind === 'human' ? item.reason.takenBy : undefined;
    const by = takenBy ? queue.get?.(takenBy)?.reason : undefined;
    if (takenBy && !(by?.kind === 'human' && by.runId)) return null;
    for (const h of [...router.sentInRun(item.botId, runId ?? '', item.enqueuedAt), ...(by?.kind === 'human' ? router.sentInRun(item.botId, by.runId ?? '', Infinity) : [])]) {
      out.push({ kind: h.kind === 'ask_person' ? 'question' : 'handoff', id: h.id, state: h.status });
    }
    return out;
  } catch (err) {
    console.warn(`[factory] what ${item.id}'s message started before could not be read: ${String(err)}`);
    return null;
  }
}

/** The running wake is a message sent again, and an earlier one on it asked
 *  for this very fan-out (heldFanouts.ts heldFanoutFingerprint), which
 *  started, waits, or is not settled: why it does not start again. */
export function sameFanoutBefore(botId: string, request: string): string | null {
  const item = currentWakeItem(botId);
  if (!sentAgain(item)) return null;
  const wakes = earlierWakes(getWakeQueue()?.list?.({ botId }) ?? [], item);
  const start = getBotFanoutReceipts()?.startsOf(botId, wakes).find((s) => s.request === request && s.tasks?.length !== 0);
  if (start) return `you started exactly this for the same message before (${start.tasks ? start.tasks.join(', ') : 'its outcome is not known yet'}); go on from that`;
  const held = getHeldFanouts()?.heldOf(botId).find((h) => h.fingerprint === request && !!h.askedBy && wakes.has(h.askedBy));
  return held ? 'you asked for exactly this for the same message before, and it starts by itself when a worker slot is free' : null;
}

/** The running wake is a message sent again, and an earlier one on it put
 *  such a request to the owner: why it is not made again. */
export function sameRequestBefore(botId: string, action: ApprovalAction, store?: 'people'): string | null {
  const item = currentWakeItem(botId);
  if (!sentAgain(item) || item.reason.kind !== 'human') return null;
  const wakes = earlierWakes(getWakeQueue()?.list?.({ botId }) ?? [], item);
  const long = action === 'skill' ? getSkillReviews()?.askedIn(botId, wakes).map((x) => ({ requestId: x.id, action, state: x.state })) ?? [] : [];
  const r = [...getApprovalService()?.askedIn(botId, wakes, humanCardIdOfRun(item.reason.runId)).filter((x) => x.ownerProfile?.store === store) ?? [], ...long].find((x) => x.action === action && x.state !== 'expired');
  return r ? `one such request was made for this message before (${r.requestId}, ${r.state}); if this is another one, ask the owner to send it as a new message` : null;
}
