/**
 * cmd.exe has no prompt hook, only the PROMPT variable: `$E` is ESC and `$P`
 * the current folder, so this reports the folder (OSC 7) at every prompt. No
 * host: that means this machine, and PROMPT cannot name it. `$P` is written
 * as it is, not percent-encoded; parseOsc7Cwd knows the shape.
 */
export const CMD_CWD_PROMPT_PREFIX = '$E]7;file:///$P$E\\';

/** Make a cmd.exe started with `env` report its folder. The prompt looks as before. */
export function reportCmdCwd(env: Record<string, string>): void {
  if (env.WMUX_SHELL_INTEGRATION === '0') return;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PROMPT') ?? 'PROMPT';
  const own = env[key] || '$P$G';
  if (!own.startsWith(CMD_CWD_PROMPT_PREFIX)) env[key] = CMD_CWD_PROMPT_PREFIX + own;
}
