import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseOsc7Cwd } from '../cwdDetect';

/**
 * What the shell hooks of a pane without the daemon report. On Windows the
 * branch comes from wmux's own watcher, which goes by the folder they report.
 */
const HOOKS = path.resolve(process.cwd(), 'src/main/pty/shell-hooks');

describe.skipIf(process.platform === 'win32')('bash.sh', () => {
  /** The hook at one prompt in `/c/work`, with stand-ins for git and for what Git Bash's own `pwd` adds. */
  const prompt = (env: Record<string, string>): string => execFileSync('bash', ['--noprofile', '--norc', '-c', `
    pwd() { if [ "$1" = -W ]; then echo C:/work/repo; else builtin pwd "$@"; fi; }
    git() { echo "from-git$COMMAND_HOOK_LOCK"; }
    . '${HOOKS}/bash.sh'
    PWD=/c/work/repo
    __wmux_prompt_hook
    git
  `], { encoding: 'utf8', env: { PATH: process.env.PATH, HOSTNAME: os.hostname(), ...env } });
  const folder = (out: string) => parseOsc7Cwd(out.split('\x1b]7;')[1]?.split('\x07')[0] ?? '');

  it('in Git Bash reports the folder by its Windows name, and no branch', () => {
    const out = prompt({ MSYSTEM: 'MINGW64' });
    expect(folder(out)).toBe('C:\\work\\repo');
    expect(out).not.toContain('7727;');
  });

  it('anywhere else reports the branch as before, with no hook around that one command', () => {
    const out = prompt({});
    expect(out).toContain('\x1b]7727;from-gittrue\x07');
    expect(out.endsWith('from-git\n')).toBe(true);
  });
});

describe('pwsh.ps1', () => {
  it('looks for git only outside Windows', () => {
    const lines = fs.readFileSync(path.join(HOOKS, 'pwsh.ps1'), 'utf8').split('\n').map((line) => line.trim());
    expect(lines.filter((line) => !line.startsWith('#') && /\bgit\b/.test(line))).toEqual([
      expect.stringMatching(/^\$gitExe = if \(\$env:OS -ne 'Windows_NT'\) \{ Get-Command git /),
      expect.stringMatching(/^\$branch = & git /),
    ]);
  });
});
