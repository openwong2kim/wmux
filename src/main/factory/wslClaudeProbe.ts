// Whether Claude Code is installed in WSL, for the Bots readiness copy only:
// on Windows the bot engine runs the Windows claude, so a claude that exists
// only in WSL still reads as not installed, and the panel says where it was
// found. Nothing runs on it and no sign-in is read.

import { execFile } from 'node:child_process';
import path from 'node:path';
import { isValidWslDistroName } from '../../shared/wslDistro';
import { enumerateWslDistros, getDefaultWslDistro } from '../pty/defaultWslDistro';

export interface WslClaudeProbeDeps {
  platform: NodeJS.Platform;
  /** The distro chosen in Settings, or null. */
  chosenDistro: () => string | null;
  /** The installed distros, the system default first (`wsl --list --quiet`). */
  listDistros: () => Promise<readonly string[]>;
  /** `wsl.exe -d <distro> -- sh -lc 'command -v claude'`: whether it printed a path. */
  findsClaude: (distro: string) => Promise<boolean>;
}

/** The distro wmux opens WSL in (the chosen one, else the system default)
 *  when its shell finds `claude`; null off Windows, with no distro, or on
 *  any failure. Never throws. */
export async function wslClaudeDistro(deps: WslClaudeProbeDeps): Promise<string | null> {
  if (deps.platform !== 'win32') return null;
  try {
    const distro = deps.chosenDistro() ?? (await deps.listDistros())[0] ?? null;
    if (!distro || !isValidWslDistroName(distro)) return null;
    return (await deps.findsClaude(distro)) ? distro : null;
  } catch {
    return null;
  }
}

function findsClaudeInWsl(distro: string): Promise<boolean> {
  const wsl = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe');
  return new Promise((resolve) => {
    try {
      execFile(wsl, ['-d', distro, '--', 'sh', '-lc', 'command -v claude'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
        resolve(!err && String(stdout).trim() !== '');
      });
    } catch {
      resolve(false);
    }
  });
}

/** The live probe for this process. */
export function probeWslClaude(): Promise<string | null> {
  return wslClaudeDistro({
    platform: process.platform,
    chosenDistro: getDefaultWslDistro,
    listDistros: enumerateWslDistros,
    findsClaude: findsClaudeInWsl,
  });
}
