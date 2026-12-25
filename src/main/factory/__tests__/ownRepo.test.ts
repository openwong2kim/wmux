import { describe, expect, it } from 'vitest';
import type { BotProfile } from '../../../shared/bot';
import { ownRepoFor } from '../ownRepo';

describe('ownRepoFor', () => {
  const bot = { engine: { kind: 'claude-sdk' }, repo: { repoKey: 'github.com/o/r', repoPath: '/code/app' } } as BotProfile;
  it('is the bot\'s repository for a worker that works in it, not for one in another or in a folder of its own', () => {
    expect(ownRepoFor(bot, { repoKey: 'github.com/o/r', preset: 'default' })).toBe('/code/app');
    expect(ownRepoFor(bot, { repoKey: 'github.com/o/r', preset: 'research' })).toBeUndefined();
    expect(ownRepoFor(bot, { repoKey: 'github.com/o/other', preset: 'default' })).toBeUndefined();
    expect(ownRepoFor(bot, {})).toBeUndefined();
    expect(ownRepoFor({ engine: bot.engine }, { repoKey: 'github.com/o/r' })).toBeUndefined();
    expect(ownRepoFor(null, { repoKey: 'github.com/o/r' })).toBeUndefined();
  });
});
