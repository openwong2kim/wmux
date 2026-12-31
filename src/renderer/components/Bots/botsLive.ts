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

export function liveLine(row: FactoryBotRow, opts: {
  workers: readonly Pick<BotWorker, 'cls' | 'name' | 'waiting'>[];
  /** How many things of this bot wait on the owner. */
  needsYou: number;
  /** The bots are off. */
  off: boolean;
  /** Just resumed, nothing reported yet (profilePresenceKey). */
  resuming: boolean;
}, t: T): string {
  if (opts.off || !row.bot.enabled) return t('botsPage.profile.off');
  // One parked in its running turn works until the turn ends.
  if (row.bot.parked && botPresence(row) !== 'running') return t(stoppedByError(row.bot) ? 'botsPage.live.stopped' : 'botsPage.live.paused');
  if (opts.resuming) return t('botsPage.profile.resuming');
  if (opts.needsYou > 0) return t('botsPage.live.waitsForYou');
  return workingLine(row, opts.workers, t) ?? t('botsPage.live.resting');
}
