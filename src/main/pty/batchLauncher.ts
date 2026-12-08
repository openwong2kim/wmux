import * as fs from 'fs';
import * as path from 'path';
import { withFreshWindowsPath } from '../../shared/windowsPathEnv';

/**
 * #3574 — does PowerShell run `launcher` (a word with no `.cmd`/`.bat` suffix:
 * `mywrap`, `C:\tools\mywrap`) as a batch file? The same lookup
 * powershell.exe 5.1 does, checked on it: each PATH folder in order (or the
 * word's own folder), and in a folder `<name>.ps1` before the PATHEXT
 * extensions in their order, so an npm folder with `codex.ps1` beside
 * `codex.cmd` runs the `.ps1`. The first hit decides.
 *
 * Read from the PATH a new pane gets (withFreshWindowsPath). Not seen from
 * here: a profile's alias or function of the same name, which PowerShell
 * prefers, a PATH the profile or the task's env changes, and an execution
 * policy that blocks the `.ps1` (5.1 then refuses the command and does not
 * fall back to the `.cmd`). False off win32.
 */
export function resolvesToBatch(
  launcher: string,
  env: Record<string, string | undefined> = withFreshWindowsPath(process.env),
  isFile: (p: string) => boolean = isRegularFile,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32' || launcher === '') return false;
  const own = path.win32.dirname(launcher);
  const name = path.win32.basename(launcher);
  const dirs = own !== '.' ? [own] : (envValue(env, 'PATH') ?? '').split(';').map((d) => d.trim()).filter((d) => path.win32.isAbsolute(d));
  const exts = ['.ps1', ...(envValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.trim().toLowerCase()).filter((e) => e.startsWith('.'))];
  for (const dir of dirs) {
    const hit = exts.find((ext) => isFile(path.win32.join(dir, name + ext)));
    if (hit !== undefined) return hit === '.cmd' || hit === '.bat';
  }
  return false;
}

/** A copied env (withFreshWindowsPath) is a plain object: its keys keep their
 *  Windows case (`Path`), so look them up case-blind. */
function envValue(env: Record<string, string | undefined>, key: string): string | undefined {
  return Object.entries(env).find(([k]) => k.toUpperCase() === key)?.[1];
}

function isRegularFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
