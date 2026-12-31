// ─── The live line: what a bot is doing, in a few words (pure) ────────────
//
// Under the bot's name in its chat's header (DESIGN.md › Bots › Chat header):
// one state, the first that holds. While it works, the list's row says it in
// place of an old message.
import type { FactoryBotRow } from '../Room/factoryPorts';
import { botPresence } from '../Room/BotChips';
import { stoppedByError } from './botsModel';
import type { BotWorker } from './botsModel';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** What the bot does now: the task of a live worker, or its own turn; null
 *  when neither runs. */
export function workingLine(row: FactoryBotRow, workers: readonly Pick<BotWorker, 'cls' | 'name' | 'waiting'>[], t: T): string | null {
  const worker = workers.find((w) => w.cls === 'running' && !w.waiting && w.name.trim());
  if (worker) return t('botsPage.live.workingOn', { task: worker.name });
  return botPresence(row) === 'running' ? t('botsPage.live.working') : null;
}

export interface LiveState {
  /** `waits`: on the owner; `still`: it takes no work now. */
  state: 'resting' | 'still' | 'working' | 'waits';
  text: string;
  /** Its own turn's start: the line counts from it. */
  since?: number;
}

export function liveLine(row: FactoryBotRow, opts: {
  workers: readonly Pick<BotWorker, 'cls' | 'name' | 'waiting'>[];
  /** The cards of this chat that wait on the owner, by kind. */
  waiting: readonly { kind: string }[];
  /** Something of this bot waits on the owner, here or elsewhere. */
  needsYou: boolean;
  /** The bots are off. */
  off: boolean;
  /** Just resumed, nothing reported yet (profilePresenceKey). */
  resuming: boolean;
}, t: T): LiveState {
  if (opts.off || !row.bot.enabled) return { state: 'still', text: t('botsPage.profile.off') };
  const running = botPresence(row) === 'running';
  // One parked in its running turn works until the turn ends.
  if (row.bot.parked && !running) return { state: 'still', text: t(stoppedByError(row.bot) ? 'botsPage.live.stopped' : 'botsPage.live.paused') };
  if (opts.resuming) return { state: 'still', text: t('botsPage.profile.resuming') };
  const count = opts.waiting.length;
  if (count > 0) return { state: 'waits', text: t(opts.waiting.every((c) => c.kind === 'approval') ? 'botsPage.live.approvals' : 'botsPage.live.answers', { count }) };
  if (opts.needsYou) return { state: 'waits', text: t('botsPage.live.waitsForYou') };
  const since = row.status?.currentTurn?.startedAt;
  if (running) return { state: 'working', text: t('botsPage.live.working'), ...(typeof since === 'number' ? { since } : {}) };
  const worker = workingLine(row, opts.workers, t);
  return worker ? { state: 'working', text: worker } : { state: 'resting', text: t('botsPage.live.resting') };
}
