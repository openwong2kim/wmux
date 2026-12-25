import type { BotProfile } from '../../shared/bot';
import { RESEARCH_PRESET } from '../../shared/ledger';
import { botRepoReadRoot } from './botRepoRead';
import { getBotStore } from './botStore';

type TaskPlace = { preset?: string; repoKey?: string };

/** The bot's repository, when a task's worker works in it: that worker reads
 *  what the bot read there by itself (wakeTaint.ts conversationHoldsBoth). */
export function ownRepoFor(bot: Pick<BotProfile, 'engine' | 'repo'> | null | undefined, task: TaskPlace | null | undefined): string | undefined {
  if (!bot?.repo || !task?.repoKey || task.repoKey !== bot.repo.repoKey || task.preset === RESEARCH_PRESET) return undefined;
  return botRepoReadRoot(bot) ?? bot.repo.repoPath;
}

export function ownRepoOfTask(botId: string, task: TaskPlace | null | undefined): string | undefined {
  return ownRepoFor(getBotStore()?.get(botId), task);
}
