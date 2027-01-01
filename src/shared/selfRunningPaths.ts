// Files that run, or decide what runs, without anyone starting them: git hooks and config,
// an agent's own settings and connectors, CI workflows. A change to one is
// marked like a destructive command (`criticalPatterns.ts`), by its path alone.

const SELF_RUNNING = new RegExp([
  String.raw`\.git/(?:.+/)?hooks/.`,
  String.raw`\.git/(?:.+/)?config(?:\.worktree)?$`,
  String.raw`\.(?:githooks|husky)/.`,
  String.raw`\.github/workflows/.`,
  String.raw`\.claude/settings[^/]*\.json$`,
  String.raw`\.mcp\.json$`,
].map((rule) => `(?:^|/)${rule}`).join('|'), 'i');

/** Whether `path` names such a file. A path with links in it counts as written and as resolved: ask for both. */
export function isSelfRunningPath(path: string): boolean {
  return SELF_RUNNING.test(path.replace(/\\/g, '/').replace(/\/(?:\.?\/)+/g, '/'));
}
