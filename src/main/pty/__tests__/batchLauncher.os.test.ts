import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolvesToBatch } from '../batchLauncher';

describe('resolvesToBatch (#3574): the lookup powershell.exe 5.1 does for a bare launcher', () => {
  const env = { Path: 'C:\\a;relative;C:\\b', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const has = (...files: string[]) => (p: string): boolean => files.some((f) => path.win32.normalize(f).toLowerCase() === p.toLowerCase());
  const resolve = (launcher: string, ...files: string[]): boolean => resolvesToBatch(launcher, env, has(...files), 'win32');

  it('a name PATHEXT finds as a .bat or .cmd first is a batch launcher', () => {
    expect(resolve('mywrap', 'C:\\a\\mywrap.bat')).toBe(true);
    expect(resolve('codex', 'C:\\b\\codex.cmd')).toBe(true);
  });

  it('in one folder .ps1 wins over PATHEXT, so an npm folder runs its .ps1 shim', () => {
    expect(resolve('codex', 'C:\\a\\codex.ps1', 'C:\\a\\codex.cmd')).toBe(false);
    expect(resolve('codex', 'C:\\a\\codex.exe', 'C:\\a\\codex.cmd')).toBe(false);
  });

  it('the first PATH folder with a hit decides', () => {
    expect(resolve('foo', 'C:\\a\\foo.cmd', 'C:\\b\\foo.ps1')).toBe(true);
    expect(resolve('foo', 'C:\\a\\foo.ps1', 'C:\\b\\foo.cmd')).toBe(false);
  });

  it('a launcher with a folder is looked up there only; a relative PATH entry is never searched', () => {
    expect(resolve('C:\\tools\\wrap', 'C:\\tools\\wrap.bat')).toBe(true);
    expect(resolve('C:\\tools\\wrap', 'C:\\a\\wrap.bat')).toBe(false);
    expect(resolve('wrap', 'relative\\wrap.bat')).toBe(false);
  });

  it('nothing found, an empty word, or another platform is not a batch launcher', () => {
    expect(resolve('claude')).toBe(false);
    expect(resolve('codex.exe', 'C:\\a\\codex.exe')).toBe(false);
    expect(resolve('')).toBe(false);
    expect(resolvesToBatch('mywrap', env, has('C:\\a\\mywrap.bat'), 'linux')).toBe(false);
  });
});
