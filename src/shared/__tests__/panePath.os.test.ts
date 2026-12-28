// The quoting a path gets for a pane, by the pane's shell, and what the real
// shells of this machine make of it. On Windows: PowerShell, cmd and Git Bash.
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { quotePathForPane } from '../panePath';

const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const CMD = 'C:\\Windows\\System32\\cmd.exe';

describe('a path as text for a pane', () => {
  it('stays bare in a POSIX shell while its characters are plain, in any language', () => {
    for (const p of ['/a/b.png', '/a/보고서.pdf', '/a/보고서.pdf'.normalize('NFD'), '/a/x+y,z:1@2%3=4_-.txt']) {
      expect(quotePathForPane(p, 'darwin', '/bin/zsh')).toBe(p);
    }
  });

  it('is in one pair of double quotes otherwise, and in single ones where those are not enough', () => {
    for (const name of ['c d', 'report(final)', '보고서(최종)', 'a;b', 'a&b', 'a|b', '*', '~x', "it's"]) {
      expect(quotePathForPane(`/r/${name}`, 'linux', '/bin/bash')).toBe(`"/r/${name}"`);
    }
    for (const name of ['$(echo X)', '`id`', '!x', 'a"b']) {
      expect(quotePathForPane(`/r/${name}`, 'linux', '/bin/bash')).toBe(`'/r/${name}'`);
    }
    expect(quotePathForPane("/r/it's $5", 'darwin')).toBe("'/r/it'\\''s $5'");
    // Outside the quotes, so fish reads it like bash and zsh.
    expect(quotePathForPane("/r/a \\'b", 'darwin')).toBe("'/r/a '\\\\''\\''b'");
  });

  it('keeps the separators of a Windows path in Git Bash, as one quoted word', () => {
    expect(quotePathForPane('C:\\a\\b.txt', 'win32', GIT_BASH)).toBe("'C:\\a\\b.txt'");
    expect(quotePathForPane("C:\\it's", 'win32', GIT_BASH)).toBe("'C:\\it'\\''s'");
  });

  it('is the /mnt path in a WSL pane, which sees a Windows drive only there', () => {
    for (const wsl of ['C:\\Windows\\System32\\wsl.exe', 'ubuntu2404.exe']) {
      expect(quotePathForPane('C:\\a b\\c.txt', 'win32', wsl)).toBe('"/mnt/c/a b/c.txt"');
    }
  });

  it('is the Linux path for a file from Explorer\'s WSL folder, and nothing for one of another distribution', () => {
    const wsl = 'C:\\Windows\\System32\\wsl.exe';
    for (const root of ['\\\\wsl.localhost\\Ubuntu', '\\\\wsl$\\ubuntu']) {
      expect(quotePathForPane(`${root}\\home\\me\\a.txt`, 'win32', wsl, 'Ubuntu')).toBe('/home/me/a.txt');
      expect(quotePathForPane(`${root}\\home\\me\\보고서(최종).pdf`, 'win32', wsl)).toBe('"/home/me/보고서(최종).pdf"');
      expect(quotePathForPane(`${root}\\home\\me\\a.txt`, 'win32', wsl, 'Debian')).toBeNull();
    }
  });

  it('has the backslashes of any other share outside the quotes, where fish reads them too', () => {
    for (const shell of ['C:\\Windows\\System32\\wsl.exe', GIT_BASH]) {
      expect(quotePathForPane('\\\\server\\x', 'win32', shell)).toBe("''\\\\''\\\\'server'\\\\'x'");
    }
  });

  it('on Windows stays bare or in double quotes where every shell there agrees, known or not', () => {
    for (const shell of ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', CMD, undefined, 'nu.exe']) {
      expect(quotePathForPane('C:\\a\\보고서.txt', 'win32', shell)).toBe('C:\\a\\보고서.txt');
      expect(quotePathForPane("C:\\a & b,c;(d)'s.txt", 'win32', shell)).toBe('"C:\\a & b,c;(d)\'s.txt"');
    }
  });

  it('is in single quotes in PowerShell with $, a backtick or a curly double quote', () => {
    for (const [shell, platform] of [['powershell.exe', 'win32'], ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'win32'], ['/usr/local/bin/pwsh', 'darwin']]) {
      expect(quotePathForPane('C:\\a $(x) `y`.txt', platform, shell)).toBe("'C:\\a $(x) `y`.txt'");
      expect(quotePathForPane("C:\\it's $x\u2019.txt", platform, shell)).toBe("'C:\\it''s $x\u2019\u2019.txt'");
      expect(quotePathForPane('C:\\a\u201Cb\u201D.txt', platform, shell)).toBe("'C:\\a\u201Cb\u201D.txt'");
    }
  });

  it('is nothing where the shell would read another name, or a line would end in it', () => {
    expect(quotePathForPane('C:\\50% off.txt', 'win32', CMD)).toBe('"C:\\50% off.txt"');
    expect(quotePathForPane('C:\\a%PATH%b.txt', 'win32', CMD)).toBeNull();
    expect(quotePathForPane('C:\\a $x.txt', 'win32', undefined)).toBeNull();
    for (const c of ['\n', '\r', '\t', '\x1b', '\x00', '\x7f', '\x85', '\x9b', '']) {
      expect(quotePathForPane(c && `/r/a${c}b`, 'darwin')).toBeNull();
    }
  });
});

const windows = process.platform === 'win32';
const NAMES = [
  'plain.txt', 'my file.txt', 'report(final).pdf', '보고서(최종).pdf', '보고서.pdf', 'ポスター.png'.normalize('NFD'),
  "it's.txt", '$HOME `x` $(y).txt', "it's $5.txt", 'wow!x!.txt', 'a;b&c.txt', 'a,b@c=d%e+f.txt', '100%.txt',
  '[1]{a,b}#~^.txt', '~x.txt', '-x.txt', '\u201Cq\u201D \u2018s\u2019 $x.txt',
  ...(windows ? [] : ['q"uote.txt', 'back\\slash.txt', "all \\ ' \" $x `y` !z.txt", 'star*?.txt', 'a|b<c>.txt']),
];

describe('read back by the shells of this machine', () => {
  let dir = '';
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux path (1) '));
    for (const name of NAMES) fs.writeFileSync(path.join(dir, name), '');
  });
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const words = (shell: string) => NAMES.map((name) => {
    const word = quotePathForPane(path.join(dir, name), process.platform, shell);
    expect(word, name).not.toBeNull();
    return word as string;
  });
  /** `ls` on standard input, where bash and zsh expand `!` as they do at a prompt. */
  const listed = (shell: string, args: string[], setup: string) => execFileSync(shell, args, {
    input: `${setup}\n${words(shell).map((w) => `ls -d -- ${w}`).join('\n')}\n`,
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 30_000,
    env: { ...process.env, HOME: dir, LC_ALL: windows ? 'C.UTF-8' : 'en_US.UTF-8' },
  }).split(/\r?\n/).filter(Boolean);
  const paths = () => NAMES.map((name) => path.join(dir, name));

  it.skipIf(!fs.existsSync(windows ? GIT_BASH : '/bin/bash'))('bash finds every file', () => {
    expect(listed(windows ? GIT_BASH : '/bin/bash', ['--noprofile', '--norc'], 'set -o history -o histexpand')).toEqual(paths());
  });

  it.skipIf(windows || !fs.existsSync('/bin/zsh'))('zsh finds every file', () => {
    expect(listed('/bin/zsh', ['-f'], 'setopt banghist')).toEqual(paths());
  });

  it.skipIf(!windows)('PowerShell finds every file', () => {
    const shell = 'powershell.exe';
    // Names come back as numbers: the console's code page would change them.
    const script = words(shell).map((w) => `[int[]][char[]](Get-Item -LiteralPath ${w}).Name -join ','`).join('\n');
    const out = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 50_000 });
    expect(out.trim().split(/\r?\n/).map((line) => String.fromCharCode(...line.split(',').map(Number)))).toEqual(NAMES);
  }, 60_000);

  it.skipIf(!windows)('cmd finds every file', () => {
    const found = words(CMD).map((w) => spawnSync(CMD, ['/d', '/s', '/c', `"chcp 65001>nul & dir /b ${w}"`],
      { encoding: 'utf8', windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).stdout.trim());
    expect(found).toEqual(NAMES);
  }, 60_000);
});
