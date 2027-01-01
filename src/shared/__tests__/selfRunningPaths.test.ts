import { describe, expect, it } from 'vitest';
import { isSelfRunningPath } from '../selfRunningPaths';

describe('isSelfRunningPath', () => {
  it.each([
    '/w/.git/hooks/pre-commit', '.git/hooks/post-merge', '/w/.git/modules/lib/hooks/pre-push', '/w/.git/config', '/w/.git/modules/lib/config', '/w/.git/config.worktree', '/w/.githooks/pre-commit', '/w/.husky/pre-commit', '.husky/_/h',
    '/w/.github/workflows/ci.yml', '/w/.claude/settings.json', '/w/.claude/settings.local.json', '~/.claude/settings.json', '/w/.mcp.json', '.mcp.json',
    'C:\\w\\.git\\hooks\\pre-commit', '/w/.git//hooks/./pre-commit', '/w/.GIT/Hooks/pre-commit',
  ])('%s', (path) => { expect(isSelfRunningPath(path)).toBe(true); });

  it.each([
    '/w/src/hooks/useChat.ts', '/w/.git/HEAD', '/w/.git/config.lock', '/w/.gitconfig.md', '/w/git/config', '/w/.github/ISSUE_TEMPLATE/bug.yml', '/w/.claude/CLAUDE.md', '/w/settings.json', '/w/my.mcp.json', '/w/.mcp.json.md', '/w/x.git/hooks/a', '/w/docs/husky/a',
  ])('not %s', (path) => { expect(isSelfRunningPath(path)).toBe(false); });
});
