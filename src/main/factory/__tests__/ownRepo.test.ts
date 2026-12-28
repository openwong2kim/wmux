import { describe, expect, it } from 'vitest';
import type { BotProfile } from '../../../shared/bot';
import { setBotStore } from '../botStore';
import { ownRepoFor, ownRepoOfTask } from '../ownRepo';

describe('ownRepo', () => {
  const bot = { engine: { kind: 'claude-sdk' }, repo: { repoKey: 'github.com/o/r', repoPath: '/code/app' } } as BotProfile;
  it('is the bot\'s repository for a worker in a worktree of it, whatever its preset; not for any other', () => {
    expect(ownRepoFor(bot, { repoKey: 'github.com/o/r', worktree: true })).toBe('/code/app');
    expect(ownRepoFor(bot, { repoKey: 'github.com/o/r', worktree: false })).toBeUndefined();
    expect(ownRepoFor(bot, { repoKey: 'github.com/o/other', worktree: true })).toBeUndefined();
    expect(ownRepoFor(bot, { worktree: true })).toBeUndefined();
    expect(ownRepoFor({ engine: bot.engine }, { repoKey: 'github.com/o/r', worktree: true })).toBeUndefined();
    expect(ownRepoFor(null, { repoKey: 'github.com/o/r', worktree: true })).toBeUndefined();
  });

  it('of a started task: only when its row names the repository its worktree is of', () => {
    setBotStore({ get: () => bot } as never);
    try {
      expect(ownRepoOfTask('bot-0000000a', { repoKey: 'github.com/o/r', gitCommonDir: '/code/app/.git' })).toBe('/code/app');
      expect(ownRepoOfTask('bot-0000000a', { repoKey: 'github.com/o/r' })).toBeUndefined();
      expect(ownRepoOfTask('bot-0000000a', null)).toBeUndefined();
    } finally {
      setBotStore(null);
    }
  });
});
