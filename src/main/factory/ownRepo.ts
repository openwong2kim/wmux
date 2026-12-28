import type { BotProfile } from '../../shared/bot';
import type { LedgerDispatch } from '../../shared/ledger';
import { botRepoReadRoot } from './botRepoRead';
import { getBotStore } from './botStore';

/** The bot's repository, for a task whose worker works in a worktree of it:
 *  that worker has by itself what the bot read there (wakeTaint.ts
 *  conversationHoldsBoth). Undefined for every other task. */
export function ownRepoFor(bot: Pick<BotProfile, 'engine' | 'repo'> | null | undefined, task: { repoKey?: string; worktree: boolean }): string | undefined {
  if (!bot?.repo || !task.worktree || !task.repoKey || task.repoKey !== bot.repo.repoKey) return undefined;
  return botRepoReadRoot(bot) ?? bot.repo.repoPath;
}

/** The same for a task that was started: its row names the repository its
 *  worktree was made in. */
export function ownRepoOfTask(botId: string, task: Pick<LedgerDispatch, 'repoKey' | 'gitCommonDir'> | null | undefined): string | undefined {
  return ownRepoFor(getBotStore()?.get(botId), { repoKey: task?.repoKey, worktree: !!task?.gitCommonDir });
}
