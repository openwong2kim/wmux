// A `claude -p` child that came up in bare mode (`--bare`, which the CLI
// documents as the future default for `-p`): it skips hooks, MCP servers,
// CLAUDE.md, auto memory and the claude.ai / keychain sign-in. Its
// `system/init` line says so only by what is missing (measured on 2.1.353):
// the built-in tools shrink to the simple-mode set and `memory_paths` is gone.
// `apiKeySource`, `mcp_servers`, skills and plugins read the same either way.

/** The built-in tools a bare child offers (`CLAUDE_CODE_SIMPLE=1`). */
const BARE_TOOLS: ReadonlySet<string> = new Set(['Bash', 'Edit', 'Read']);

/**
 * The line Chat View shows for a bare child. The daemon sends it as the error
 * text, and the view shows it in the reader's language
 * (`chatv2.bareMode`); this English text is the marker the view matches.
 */
export const CHATV2_BARE_MODE_NOTICE =
  'Claude CLI started in bare mode: sign-in, hooks and MCP servers were not loaded';

/**
 * Whether a `system/init` line comes from a bare child: every built-in tool
 * it lists is one of Bash, Edit and Read (MCP tools, `mcp__…`, aside), there
 * is at least one, and it has no `memory_paths`. Both signs must hold, so
 * auto memory turned off by a setting alone does not count.
 */
export function isBareClaudeInit(rec: Record<string, unknown>): boolean {
  if (rec.type !== 'system' || rec.subtype !== 'init') return false;
  if (!Array.isArray(rec.tools) || 'memory_paths' in rec) return false;
  if (!rec.tools.every((tool) => typeof tool === 'string')) return false;
  const builtIn = (rec.tools as string[]).filter((tool) => !tool.startsWith('mcp__'));
  return builtIn.length > 0 && builtIn.every((tool) => BARE_TOOLS.has(tool));
}
