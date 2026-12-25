import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolvePtyCreateCwd, resolvePtyCreateCwdForShell, validatePtyCwd } from '../resolvePtyCwd';

afterEach(() => vi.restoreAllMocks());

describe('validatePtyCwd', () => {
  it('returns a resolved path only when stat reports a directory', () => {
    const stat = vi.spyOn(fs, 'statSync');
    stat.mockReturnValueOnce({ isDirectory: () => true } as fs.Stats);
    stat.mockReturnValueOnce({ isDirectory: () => false } as fs.Stats);

    expect(validatePtyCwd('relative-directory')).toBe(path.resolve('relative-directory'));
    expect(validatePtyCwd('relative-file')).toBeUndefined();
  });

  it('treats missing, inaccessible, or concurrently removed paths as invalid', () => {
    vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    });

    expect(validatePtyCwd('removed-directory')).toBeUndefined();
  });

  it('rejects UNC paths before touching the filesystem on Windows', () => {
    if (process.platform !== 'win32') return;
    const stat = vi.spyOn(fs, 'statSync');
    expect(validatePtyCwd('\\\\server\\share')).toBeUndefined();
    expect(stat).not.toHaveBeenCalled();
  });
});

describe('resolvePtyCreateCwd', () => {
  // #1941 — the folder the shell was in, not the one it was spawned in; the
  // order every daemon recovery path uses.
  it('prefers a valid live cwd for a dead-session replacement', () => {
    const validate = vi.fn((cwd?: string) => cwd);
    expect(resolvePtyCreateCwd('C:\\profile', {
      spawnCwd: 'D:\\spawn',
      cwd: 'D:\\live',
    }, validate)).toEqual({
      incomingCwd: 'D:\\live',
      safeCwd: 'D:\\live',
      source: 'recovery-cwd',
    });
    expect(validate).toHaveBeenCalledTimes(1);
  });

  it('falls back to the persisted spawnCwd when the live cwd no longer validates', () => {
    const validate = vi.fn((cwd?: string) => cwd === 'D:\\spawn' ? 'D:\\spawn' : undefined);
    expect(resolvePtyCreateCwd(undefined, {
      spawnCwd: 'D:\\spawn',
      cwd: 'D:\\removed-or-a-file',
    }, validate)).toEqual({
      incomingCwd: 'D:\\spawn',
      safeCwd: 'D:\\spawn',
      source: 'recovery-spawnCwd',
    });
  });

  it('uses the spawnCwd when the shell never reported a cwd', () => {
    expect(resolvePtyCreateCwd(undefined, { spawnCwd: 'D:\\spawn' }, (cwd) => cwd)).toEqual({
      incomingCwd: 'D:\\spawn',
      safeCwd: 'D:\\spawn',
      source: 'recovery-spawnCwd',
    });
  });

  it('selects home fallback when no dead-session cwd validates', () => {
    expect(resolvePtyCreateCwd('C:\\profile', {
      spawnCwd: 'D:\\missing',
      cwd: 'E:\\missing',
    }, () => undefined)).toEqual({
      incomingCwd: 'D:\\missing',
      source: 'recovery-home',
      missingCwd: 'E:\\missing',
    });
  });

  it('selects home fallback for a known recovery with no cwd metadata', () => {
    expect(resolvePtyCreateCwd('C:\\profile', {}, () => undefined)).toEqual({
      incomingCwd: undefined,
      source: 'recovery-home',
    });
  });

  it('preserves ordinary create behavior when no recovery exists', () => {
    expect(resolvePtyCreateCwd('C:\\profile', undefined, (cwd) => cwd)).toEqual({
      incomingCwd: 'C:\\profile',
      safeCwd: 'C:\\profile',
      source: 'requested',
    });
  });
});


describe.runIf(process.platform === 'win32')('WSL cwd handoff', () => {
  it('keeps Linux paths for distro-side validation', async () => {
    const stat = vi.spyOn(fs, 'statSync');
    expect((await resolvePtyCreateCwdForShell('/home/user/project', undefined, 'wsl.exe')).safeCwd).toBe('/home/user/project');
    expect(stat).not.toHaveBeenCalled();
  });

  it('recovers the last Linux cwd instead of the legacy Windows spawn directory', async () => {
    const stat = vi.spyOn(fs, 'statSync');
    expect(await resolvePtyCreateCwdForShell(undefined, {
      spawnCwd: 'C:\\Users\\user', cwd: '~/project',
    }, 'wsl.exe')).toEqual({ incomingCwd: '~/project', safeCwd: '~/project', source: 'recovery-cwd' });
    expect(stat).not.toHaveBeenCalled();
  });
});

// #3443 — the folder a create wanted, gone, is named so the pane can say it
// opened in home; a folder that is only refused (a file) is not "gone".
describe('resolvePtyCreateCwd — missingCwd', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-cwd-'));

  it('names a requested folder that no longer exists', () => {
    const gone = path.join(tmp(), 'removed');
    expect(resolvePtyCreateCwd(gone, undefined)).toMatchObject({ safeCwd: undefined, missingCwd: gone });
  });

  it('names the live recovery folder first when neither recovery folder exists', () => {
    const root = tmp();
    const live = path.join(root, 'live');
    const spawn = path.join(root, 'spawn');
    expect(resolvePtyCreateCwd(undefined, { cwd: live, spawnCwd: spawn })).toMatchObject({ source: 'recovery-home', missingCwd: live });
  });

  it('does not name a folder that exists, or a path that is a file', () => {
    const root = tmp();
    const file = path.join(root, 'f');
    fs.writeFileSync(file, '');
    expect(resolvePtyCreateCwd(root, undefined).missingCwd).toBeUndefined();
    expect(resolvePtyCreateCwd(file, undefined).missingCwd).toBeUndefined();
  });
});
