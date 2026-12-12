// Whether Claude Code is installed in WSL, for the Bots readiness copy only:
// on Windows the bot engine runs the Windows claude, so a claude that exists
// only in WSL still reads as not installed, and the panel says where it was
// found. Nothing runs on it and no sign-in is read.

import { execFile } from 'node:child_process';
import path from 'node:path';
import { isValidWslDistroName } from '../../shared/wslDistro';
import { getDefaultWslDistro } from '../pty/defaultWslDistro';

export interface WslClaudeProbeDeps {
  platform: NodeJS.Platform;
  /** The distro chosen in Settings, or null (the system default). */
  chosenDistro: () => string | null;
  /** Asks `distro` (null: the system default, no `-d`) whether its shell
   *  finds `claude`; resolves the distro's own name (`$WSL_DISTRO_NAME`)
   *  when it does, else null. */
  findClaude: (distro: string | null) => Promise<string | null>;
}

/** The distro wmux opens WSL in (the chosen one, else the system default)
 *  when its shell finds `claude`; null off Windows or on any failure.
 *  Never throws. */
export async function wslClaudeDistro(deps: WslClaudeProbeDeps): Promise<string | null> {
  if (deps.platform !== 'win32') return null;
  try {
    const chosen = deps.chosenDistro();
    if (chosen !== null && !isValidWslDistroName(chosen)) return null;
    const found = await deps.findClaude(chosen);
    return found && isValidWslDistroName(found) ? found : null;
  } catch {
    return null;
  }
}

// The system default has no name here (`wsl --list --quiet` is sorted), so
// the distro reports its own: WSL sets WSL_DISTRO_NAME in every distro.
const FIND_CLAUDE = 'command -v claude >/dev/null 2>&1 && printf %s "$WSL_DISTRO_NAME"';

/** `wsl.exe` arguments for the probe. `--exec` runs sh directly, so the
 *  script reaches it as one argument instead of going through the distro's
 *  own shell first. Pure. */
export function wslFindClaudeArgs(distro: string | null): string[] {
  return [...(distro ? ['-d', distro] : []), '--exec', 'sh', '-lc', FIND_CLAUDE];
}

function findClaudeInWsl(distro: string | null): Promise<string | null> {
  const wsl = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe');
  const args = wslFindClaudeArgs(distro);
  return new Promise((resolve) => {
    try {
      execFile(wsl, args, { timeout: 5000, windowsHide: true }, (err, stdout) => {
        const name = err ? '' : String(stdout).trim();
        resolve(name || null);
      });
    } catch {
      resolve(null);
    }
  });
}

/** How long one WSL answer is reused. Readiness is asked on every window
 *  focus and every few seconds while a sign-in is open, and each probe can
 *  start the WSL VM. */
export const WSL_CLAUDE_PROBE_TTL_MS = 60_000;

/** One answer per distro choice for `ttlMs`, shared by callers meanwhile. Pure
 *  apart from `now`. */
export function cachedProbe(
  probe: (chosen: string | null) => Promise<string | null>,
  now: () => number = Date.now,
  ttlMs: number = WSL_CLAUDE_PROBE_TTL_MS,
): (chosen: string | null) => Promise<string | null> {
  let last: { chosen: string | null; at: number; answer: Promise<string | null> } | null = null;
  return (chosen) => {
    if (last && last.chosen === chosen && now() - last.at < ttlMs) return last.answer;
    const answer = probe(chosen);
    last = { chosen, at: now(), answer };
    return answer;
  };
}

const liveProbe = cachedProbe((chosen) => wslClaudeDistro({
  platform: process.platform,
  chosenDistro: () => chosen,
  findClaude: findClaudeInWsl,
}));

/** The live probe for this process. */
export function probeWslClaude(): Promise<string | null> {
  return liveProbe(getDefaultWslDistro());
}
