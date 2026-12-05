import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tightenWmuxDirMode, type WmuxDirModeDeps } from '../wmuxDirMode';

function stat(over: { dir?: boolean; link?: boolean; uid?: number; mode?: number }): fs.Stats {
  return {
    isDirectory: () => over.dir ?? true,
    isSymbolicLink: () => over.link ?? false,
    uid: over.uid ?? 1000,
    mode: over.mode ?? 0o40775,
  } as fs.Stats;
}

function deps(st: fs.Stats | null, chmodThrows = false): WmuxDirModeDeps & { chmods: Array<[string, number]> } {
  const chmods: Array<[string, number]> = [];
  return {
    chmods,
    platform: 'linux',
    uid: 1000,
    lstat: () => {
      if (!st) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return st;
    },
    chmod: (p, mode) => {
      if (chmodThrows) throw new Error('EPERM');
      chmods.push([p, mode]);
    },
  };
}

describe('tightenWmuxDirMode', () => {
  it('tightens a group/world-accessible directory to 0700', () => {
    const d = deps(stat({ mode: 0o40775 }));
    expect(tightenWmuxDirMode('/h/.wmux', d)).toBe('tightened');
    expect(d.chmods).toEqual([['/h/.wmux', 0o700]]);
  });

  it('leaves an already private directory alone', () => {
    const d = deps(stat({ mode: 0o40700 }));
    expect(tightenWmuxDirMode('/h/.wmux', d)).toBe('already-private');
    expect(d.chmods).toEqual([]);
  });

  it('never follows a link or touches a non-directory', () => {
    expect(tightenWmuxDirMode('/h/.wmux', deps(stat({ link: true })))).toBe('not-a-directory');
    expect(tightenWmuxDirMode('/h/.wmux', deps(stat({ dir: false })))).toBe('not-a-directory');
  });

  it('never touches a directory another user owns', () => {
    const d = deps(stat({ uid: 0 }));
    expect(tightenWmuxDirMode('/h/.wmux', d)).toBe('foreign-owner');
    expect(d.chmods).toEqual([]);
  });

  it('reports a missing directory and a failed chmod without throwing', () => {
    expect(tightenWmuxDirMode('/h/.wmux', deps(null))).toBe('missing');
    expect(tightenWmuxDirMode('/h/.wmux', deps(stat({}), true))).toBe('failed');
  });

  it('does nothing on Windows', () => {
    const d = { ...deps(stat({})), platform: 'win32' as const };
    expect(tightenWmuxDirMode('C:\\Users\\u\\.wmux', d)).toBe('skipped-platform');
  });
});

describe.skipIf(process.platform === 'win32')('tightenWmuxDirMode on a real directory', () => {
  let dir = '';
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  it('makes a 0775 directory 0700', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-dirmode-'));
    fs.chmodSync(dir, 0o775);
    expect(tightenWmuxDirMode(dir)).toBe('tightened');
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });
});
