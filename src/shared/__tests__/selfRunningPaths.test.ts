import { describe, expect, it } from 'vitest';
import { isSelfRunningPath } from '../selfRunningPaths';

describe('isSelfRunningPath', () => {
  it.each([
    '/w/.git/hooks/pre-commit', '.git/hooks/post-merge', '/w/.git/modules/lib/hooks/pre-push', '/w/.git/config', '/w/.git/modules/lib/config', '/w/.git/config.worktree', '/w/.githooks/pre-commit', '/w/.husky/pre-commit', '.husky/_/h',
    '/w/.github/workflows/ci.yml', '/w/.claude/settings.json', '/w/.claude/settings.local.json', '~/.claude/settings.json', '/w/.mcp.json', '.mcp.json',
    'C:\\w\\.git\\hooks\\pre-commit', '/w/.git//hooks/./pre-commit', '/w/.GIT/Hooks/pre-commit',
    'C:\\w\\.Claude\\Settings.json', 'C:/w\\.github/workflows\\ci.yml', '\\\\srv\\share\\w\\.mcp.json', 'C:\\w\\.claude\\settings.json.', 'C:\\w\\.claude.\\settings.json', 'C:\\w\\.mcp.json::$DATA', 'C:.mcp.json',
  ])('%s', (path) => { expect(isSelfRunningPath(path)).toBe(true); });

  it.each([
    '/w/src/hooks/useChat.ts', '/w/.git/HEAD', '/w/.git/config.lock', '/w/.gitconfig.md', '/w/git/config', '/w/.github/ISSUE_TEMPLATE/bug.yml', '/w/.claude/CLAUDE.md', '/w/settings.json', '/w/my.mcp.json', '/w/.mcp.json.md', '/w/x.git/hooks/a', '/w/docs/husky/a', 'C:\\w\\src\\hooks\\a.ts', 'C:\\w\\config',
  ])('not %s', (path) => { expect(isSelfRunningPath(path)).toBe(false); });

  it('takes time in step with the length of the path', () => {
    for (const part of ['a:', '.git/', '.git/a', '. ', 'a.', '/.', '.claude/settings', 'hooks/']) {
      const path = `${part.repeat(1_000_000)}/a.ts`;
      const started = Date.now();
      isSelfRunningPath(path);
      expect(Date.now() - started, part).toBeLessThan(5_000);
    }
  });
});
