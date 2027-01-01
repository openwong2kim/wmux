// Files that run, or decide what runs, without anyone starting them: git hooks and config,
// an agent's own settings and connectors, CI workflows. A change to one is
// marked like a destructive command (`criticalPatterns.ts`), by its path alone.

const SELF_RUNNING = new RegExp([
  String.raw`\.(?:githooks|husky)/.`,
  String.raw`\.github/workflows/.`,
  String.raw`\.claude/settings[^/]*\.json$`,
  String.raw`\.mcp\.json$`,
].map((rule) => `(?:^|[/:])${rule}`).join('|'), 'i');

/** In a `.git` folder, at any depth: a submodule and a worktree have their own. Looked for after the first `.git/` only, so a long path is read once. */
const GIT_FOLDER = /(?:^|[/:])\.git\//i;
const IN_GIT = /(?:^|\/)(?:hooks\/.|config(?:\.worktree)?$)/i;

/**
 * Whether `path` names such a file, with either separator. A path with links
 * in it counts as written and as resolved: ask for both. Windows takes
 * `settings.json.` and `settings.json::$DATA` for the file itself.
 */
export function isSelfRunningPath(path: string): boolean {
  const slashed = path.replace(/\\/g, '/');
  // A stream of the file: what follows a colon in the last name, but not a drive's.
  const stream = slashed.indexOf(':', slashed.lastIndexOf('/') + 3);
  const names = (stream < 0 ? slashed : slashed.slice(0, stream)).replace(/([^/. ])[. ]+(?=\/|$)/g, '$1').replace(/\/(?:\.?\/)+/g, '/');
  const git = GIT_FOLDER.exec(names);
  return SELF_RUNNING.test(names) || (!!git && IN_GIT.test(names.slice(git.index + git[0].length)));
}
