// @wmux-lane unit — 'win32' here is the path flavour under test (node:path is mocked to path.win32), not this machine's platform.
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A repository at a network address (`\\server\share`) is not read: its folder
 * shows no branch, and nobody asks about the address. One on a server the
 * person has a drive from is read as before. Run on any host against a Windows
 * disk made up here, which records every path it is asked about.
 */
const disk = vi.hoisted(() => ({
  /** Path → text; a folder exists where a file is below it. */
  files: new Map<string, string>(),
  asked: [] as string[],
  /** The real path of a mapped drive. */
  mapped: new Map<string, string>(),
  /** A link → where it leads. */
  links: new Map<string, string>(),
  /** What does not answer: questions about paths that start with it wait until it is taken out. */
  silent: new Set<string>(),
  /** What takes this long to answer each question. */
  slow: new Map<string, number>(),
  waiting: [] as Array<{ path: string; go: () => void }>,
  /** Programs started, by name. */
  started: [] as string[],
  /** What `net use` prints; null when it never answers. */
  drives: '' as string | null,
  /** How often it was run. */
  listed: 0,
}));

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const run = (file: string, args: string[]): string => {
    if (/\\System32\\net\.exe$/i.test(file) && args.join() === 'use') {
      disk.listed += 1;
      if (disk.drives === null) throw new Error('ended, no answer in time');
      return disk.drives;
    }
    disk.started.push(file);
    return args.includes('--absolute-git-dir') ? '.git\n.git\n' : '# branch.ab +1 -0\n';
  };
  const execFile = Object.assign((file: string, args: string[], _opts: object, done: (err: null, stdout: string, stderr: string) => void) => { done(null, run(file, args), ''); }, {
    [promisify.custom]: (file: string, args: string[], opts?: { timeout?: number }) => new Promise((resolve, reject) => {
      try {
        resolve({ stdout: run(file, args), stderr: '' });
      } catch (err) {
        setTimeout(() => reject(err), opts?.timeout);
      }
    }),
  });
  const execFileSync = run;
  return { ...actual, execFile, execFileSync, default: { ...actual, execFile, execFileSync } };
});

vi.mock('node:path', async () => {
  const actual = await vi.importActual<typeof import('node:path')>('node:path');
  return { ...actual.win32, default: actual.win32 };
});

vi.mock('node:fs', async () => {
  const { constants } = await vi.importActual<typeof import('node:fs')>('node:fs');
  const { deliberateSleep } = await import('../../../test-utils/waitFor');
  const failure = (code: string, p: string) => Object.assign(new Error(`${code}: ${p}`), { code });
  /** Where a path leads through the links on its way. */
  const follow = (p: string): string => {
    for (const [link, to] of disk.links) if (`${p}\\`.toLowerCase().startsWith(`${link}\\`.toLowerCase())) return to + p.slice(link.length);
    return p;
  };
  const kind = (p: string): 'file' | 'dir' | null => {
    const at = follow(p).replace(/\\+$/, '').toLowerCase();
    for (const f of disk.files.keys()) {
      if (f.toLowerCase() === at) return 'file';
      if (f.toLowerCase().startsWith(`${at}\\`)) return 'dir';
    }
    return null;
  };
  const ask = <T>(answer: (p: string) => T) => (p: string): T => { disk.asked.push(p); return answer(p); };
  const stat = ask((p) => {
    const k = kind(p);
    if (!k) throw failure('ENOENT', p);
    return { isFile: () => k === 'file', isDirectory: () => k === 'dir', isSymbolicLink: () => false };
  });
  const read = ask((p) => {
    for (const [f, text] of disk.files) if (f.toLowerCase() === follow(p).toLowerCase()) return text;
    throw failure('ENOENT', p);
  });
  const real = ask((p) => {
    if (!kind(p)) throw failure('ENOENT', p);
    const at = follow(p);
    const share = disk.mapped.get(at.slice(0, 2));
    return share ? share + at.slice(2) : at;
  });
  const readlink = ask((p) => {
    const to = disk.links.get(p);
    if (to === undefined) throw failure('EINVAL', p);
    return to;
  });
  const later = <T>(fn: (p: string) => T, through = true) => async (p: string) => {
    const at = (through ? follow(p) : p).toLowerCase();
    if ([...disk.silent].some((s) => at.startsWith(s.toLowerCase()))) await new Promise<void>((go) => { disk.waiting.push({ path: p, go }); });
    const slow = [...disk.slow].find(([s]) => at.startsWith(s.toLowerCase()));
    if (slow) await deliberateSleep(slow[1], 'a drive that takes its time, inside this stand-in');
    return fn(p);
  };
  const fs = {
    constants,
    statSync: (p: string, opts?: { throwIfNoEntry?: boolean }) => {
      try { return stat(p); } catch (err) { if (opts?.throwIfNoEntry === false) return undefined; throw err; }
    },
    lstatSync: stat,
    readFileSync: read,
    existsSync: ask((p) => kind(p) !== null),
    realpathSync: Object.assign((p: string) => real(p), { native: real }),
    promises: { stat: later(stat), readFile: later(read), realpath: later(real), readlink: later(readlink, false) },
  };
  return { ...fs, default: fs };
});

import { GitContextWatcher, parseHead, resolveRepoState, type GitWatchFactory, type ProbeIo } from '../gitContextWatch';
import { networkRepoRefusal } from '../networkRepo';
import { silentDriveOf } from '../../daemon/silentDrive';
import { GitSyncStatusCache } from '../../metadata/GitSyncStatusCache';
import { GIT_BRANCH_MISS_TTL_MS, MetadataCollector } from '../../metadata/MetadataCollector';
import { execInPaneFolder, readFilesInPaneFolder } from '../../metadata/paneFolderExec';
import { PrStatusCache } from '../../metadata/PrStatusCache';
import { runGit } from '../../git/siblingCollision';
import { SILENT_DRIVE_MS } from '../../../shared/driveLanes';
import { ASK_AGAIN_MS, forgetServers, serversIn } from '../../../shared/networkServers';
import { leftoverGitEntry } from '../../worktask/TaskWorktreeManager';
import { readWorktreeGitFacts } from '../../agents/botWorkerFence';
import fs from 'node:fs';

const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
const watchers: GitContextWatcher[] = [];
beforeAll(() => { Object.defineProperty(process, 'platform', { ...platform, value: 'win32' }); });
afterAll(() => { Object.defineProperty(process, 'platform', platform); });
beforeEach(() => {
  disk.files.clear();
  disk.mapped.clear();
  disk.links.clear();
  disk.slow.clear();
  disk.asked.length = 0;
  disk.started.length = 0;
  drives({ N: '\\\\nas\\Team Files' });
  disk.listed = 0;
});
afterEach(() => { for (const w of watchers.splice(0)) w.dispose(); });

/** `C:\work` with a `.git` file that names `gitdir`, and a folder in it. */
function work(gitdir: string): void {
  disk.files.set('C:\\work\\.git', `gitdir: ${gitdir}\n`);
  disk.files.set('C:\\work\\src\\a.txt', 'a');
}
/** A git dir with a branch checked out. */
function repository(gitDir: string, branch: string): void {
  disk.files.set(`${gitDir}\\HEAD`, `ref: refs/heads/${branch}\n`);
  disk.files.set(`${gitDir}\\objects\\x`, '');
  disk.files.set(`${gitDir}\\refs\\x`, '');
}
/** The person's drives, as `net use` lists them. */
function drives(letters: Record<string, string>): void {
  forgetServers();
  disk.drives = `New connections will be remembered.\r\n\r\n\r\nStatus       Local     Remote                    Network\r\n\r\n${'-'.repeat(79)}\r\n`
    + Object.entries(letters).map(([l, to]) => `OK           ${l}:        ${to.length < 25 ? `${to.padEnd(26)}` : `${to}\r\n${' '.repeat(48)}`}Microsoft Windows Network\r\n`).join('')
    + 'The command completed successfully.\r\n\r\n';
}
/** Everything asked about that is no folder on a drive letter. */
const askedOffDrives = () => disk.asked.filter((p) => !/^[A-Za-z]:[^?]*$/.test(p));

const NETWORK = [
  '//server/share/repo/.git/worktrees/work',
  '\\\\server\\share\\repo\\.git\\worktrees\\work',
  '/\\server/share\\repo/.git',
  '//server/share',
  '\\\\?\\UNC\\server\\share\\repo\\.git',
  '//?/C:/repo/.git',
  '\\??\\UNC\\server\\share\\repo\\.git',
  '//wsl$/../../server/share/repo/.git',
];

/** Every probe answered by the made-up disk, as a reader process would. */
const io: ProbeIo = async ({ op, path: p }) => {
  try {
    if (op === 'read') return fs.readFileSync(p, 'utf8');
    if (op === 'realpath') return fs.realpathSync.native(p);
    if (op === 'open') return fs.statSync(p).isDirectory() ? 'opened' : null;
    return fs.statSync(p).isDirectory() ? 'dir' : 'file';
  } catch {
    return op === 'stat' ? 'missing' : null;
  }
};

/** A watcher: the daemon's (every read through `io`), or the app's own (only a WSL share through it). */
function watching(daemon: boolean) {
  const armed: string[] = [];
  const watch: GitWatchFactory = (target) => {
    armed.push(target);
    return { close() { /* nothing to close */ }, on() { return this; } };
  };
  const w = new GitContextWatcher(watch, { io, offLoop: daemon });
  watchers.push(w);
  const events: Array<Record<string, unknown>> = [];
  w.on('git', (e) => events.push(e));
  return { w, events, armed };
}
/** What one says about `cwd`. */
async function seen(cwd: string, daemon: boolean) {
  const { w, events, armed } = watching(daemon);
  w.update('p', cwd);
  await vi.waitFor(() => { if (!events.length) throw new Error('no answer yet'); }, { timeout: 5_000 });
  return { events, armed };
}

describe('a repository at a network address', () => {
  for (const [i, gitdir] of NETWORK.entries()) {
    it(`is not read, and git is not asked (${i + 1} of ${NETWORK.length})`, async () => {
      work(gitdir);
      for (const cwd of ['C:\\work', 'C:\\work\\src']) {
        for (const daemon of [true, false]) {
          const { events, armed } = await seen(cwd, daemon);
          expect(events).toEqual([{ sessionId: 'p', branch: null, isWorktree: false }]);
          expect(armed.filter((p) => !/^C:/.test(p))).toEqual([]);
        }
        expect(resolveRepoState(cwd)).toMatchObject({ repo: null, conclusive: false });
        // Nor by the app itself, which looks where the watcher has no branch.
        expect(await new MetadataCollector().getGitBranch(cwd)).toBeUndefined();
        expect(await new GitSyncStatusCache().get(cwd)).toBeNull();
        expect(await new PrStatusCache(Date.now, undefined, () => true).get(cwd, 'main')).toBeNull();
        expect(await runGit(['rev-parse', '--show-toplevel'], cwd)).toMatchObject({ failed: true, timedOut: false });
        expect(disk.started).toEqual([]);
      }
      expect(await leftoverGitEntry('C:\\work')).toMatch(/network address/);
      expect(disk.listed).toBe(1);
      expect(() => readWorktreeGitFacts('C:\\work')).toThrow(/network address/);
      expect(askedOffDrives()).toEqual([]);
    });
  }

  it('is not read, whichever file of a folder leads to it', async () => {
    const head = 'ref: refs/heads/main\n';
    const layouts: Array<Record<string, string>> = [
      { '.git': 'gitdir: C:/repo/.git/worktrees/work\n' },
      { '.git\\HEAD': head, '.git\\commondir': '//server/share/repo/.git\n' },
      { HEAD: head, commondir: '//server/share/repo/.git\n' },
    ];
    disk.files.set('C:\\repo\\.git\\worktrees\\work\\HEAD', head);
    disk.files.set('C:\\repo\\.git\\worktrees\\work\\commondir', '//server/share/repo/.git\r\n');
    // git goes by a name as it is written.
    layouts.push({ '.git': 'gitdir: /mnt/c/other\n' });
    disk.files.set('C:\\mnt\\c\\other\\HEAD', head);
    disk.files.set('C:\\mnt\\c\\other\\commondir', '//server/share/repo/.git\n');
    for (const layout of layouts) {
      for (const [name, text] of Object.entries(layout)) disk.files.set(`C:\\work\\${name}`, text);
      expect(await networkRepoRefusal('C:\\work')).toBe('network');
      expect(await new GitSyncStatusCache().get('C:\\work')).toBeNull();
      for (const name of Object.keys(layout)) disk.files.delete(`C:\\work\\${name}`);
    }
    expect(disk.started).toEqual([]);
    expect(askedOffDrives()).toEqual([]);
  });

  it('is read where the person asked for the folder', async () => {
    work('//server/share/repo/.git/worktrees/work');
    for (const read of [execInPaneFolder, readFilesInPaneFolder]) {
      await expect(read('git', ['status'], { cwd: 'C:\\work' })).rejects.toThrow(/network/);
      expect(disk.started.splice(0)).toEqual([]);
      expect(await read('git', ['status'], { cwd: 'C:\\work', requested: true })).toMatchObject({ stdout: expect.stringContaining('branch.ab') });
      expect(disk.started.splice(0)).not.toEqual([]);
    }
  });

  it('is found in the folders above, as far as git looks', async () => {
    work('//server/share/repo/.git');
    // Not a repository: git looks further up.
    repository('C:\\work\\src\\.git', 'inner');
    for (const head of ['', 'x\n', 'REF: refs/heads/main\n', 'ref:\u00a0refs/heads/main\n', 'ref:\vrefs/heads/main\n', `ref:${' '.repeat(255)}refs/heads/main\n`, `${'0'.repeat(39)}\n`]) {
      disk.files.set('C:\\work\\src\\.git\\HEAD', head);
      expect(await networkRepoRefusal('C:\\work\\src')).toBe('network');
    }
    for (const part of ['HEAD', 'objects\\x', 'refs\\x']) {
      repository('C:\\work\\src\\.git', 'inner');
      disk.files.delete(`C:\\work\\src\\.git\\${part}`);
      expect(await networkRepoRefusal('C:\\work\\src')).toBe('network');
    }
    // A repository of its own, which git takes.
    repository('C:\\work\\src\\.git', 'inner');
    expect(await networkRepoRefusal('C:\\work\\src')).toBeNull();
    expect(await new GitSyncStatusCache().get('C:\\work\\src')).toMatchObject({ ahead: 1 });
    disk.files.set('C:\\work\\src\\.git\\HEAD', `${'0'.repeat(40)}\n`);
    expect(await networkRepoRefusal('C:\\work\\src')).toBeNull();
    expect(askedOffDrives()).toEqual([]);
  });

  it('is not known where a file on the way cannot be read', async () => {
    work('C:/repo/.git/worktrees/work');
    const busy = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    for (const op of ['stat', 'readFile'] as const) {
      const asIs = fs.promises[op] as (p: unknown) => Promise<never>;
      vi.spyOn(fs.promises, op).mockImplementation(async (p: unknown) => { if (/\.git$/.test(String(p))) throw busy; return asIs(p); });
      expect(await networkRepoRefusal('C:\\work')).toBe('unknown');
      // Not a timeout: the collision watch passes over it and comes back as before.
      expect(await runGit(['rev-parse', 'HEAD'], 'C:\\work')).toMatchObject({ failed: true, timedOut: false });
      vi.restoreAllMocks();
    }
    expect(await networkRepoRefusal('C:\\work')).toBeNull();
  });

  it('is not touched while the drives are not known, holds up no other pane, and is read once they are', async () => {
    vi.useFakeTimers();
    try {
      forgetServers();
      disk.drives = null;
      work('//nas/Team Files/repo/.git/worktrees/work');
      repository('\\\\nas\\Team Files\\repo\\.git\\worktrees\\work', 'feature');
      repository('C:\\repo\\.git', 'main');
      // One pane with the daemon and one without, each beside another repository.
      const both = [watching(true), watching(false)];
      for (const { w } of both) { w.update('there', 'C:\\work'); w.update('other', 'C:\\repo'); }
      const collector = new MetadataCollector();
      const asked = collector.getGitBranch('C:\\work');
      await vi.advanceTimersByTimeAsync(1_900);
      for (const { events } of both) expect(events).toEqual([{ sessionId: 'other', branch: 'main', isWorktree: false }]);
      await vi.advanceTimersByTimeAsync(100);
      for (const { events } of both) expect(events.slice(1)).toEqual([{ sessionId: 'there', branch: null, isWorktree: false }]);
      expect(await asked).toBeUndefined();
      // Not known is not "no": the collision watch keeps what it had.
      expect(await networkRepoRefusal('C:\\work')).toBe('unknown');
      expect(await runGit(['rev-parse', 'HEAD'], 'C:\\work')).toMatchObject({ failed: true, timedOut: false });
      expect(await leftoverGitEntry('C:\\work')).toMatch(/network address/);
      // One question for all of them.
      expect(disk.listed).toBe(1);
      expect(() => readWorktreeGitFacts('C:\\work')).toThrow(/network address/);
      expect(askedOffDrives()).toEqual([]);
      expect(disk.started).toEqual([]);

      drives({ N: '\\\\nas\\Team Files' });
      await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS + GIT_BRANCH_MISS_TTL_MS);
      for (const { events } of both) expect(events.at(-1)).toEqual({ sessionId: 'there', branch: 'feature', isWorktree: true });
      expect(await collector.getGitBranch('C:\\work')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is told from a repository on the folder\'s own disk', () => {
    disk.files.set('\\\\?\\C:\\work\\.git', 'gitdir: ../repo/.git/worktrees/work\n');
    disk.files.set('\\\\?\\C:\\repo\\.git\\worktrees\\work\\HEAD', 'ref: refs/heads/feature\n');
    expect(resolveRepoState('\\\\?\\C:\\work').repo).toMatchObject({ isWorktree: true });
    disk.files.set('\\\\?\\C:\\work\\.git', 'gitdir: //?/UNC/server/share/repo/.git\n');
    expect(resolveRepoState('\\\\?\\C:\\work')).toMatchObject({ repo: null, conclusive: false });
    expect(disk.asked.filter((p) => /server/.test(p))).toEqual([]);
  });

  it('starts no bot in a worktree of it', () => {
    work('C:\\repo\\.git\\worktrees\\work');
    disk.files.set('C:\\repo\\.git\\worktrees\\work\\commondir', '//server/share/repo/.git\n');
    expect(() => readWorktreeGitFacts('C:\\work')).toThrow(/network address/);
    expect(askedOffDrives()).toEqual([]);
  });
});

describe('a drive that does not answer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(async () => {
    disk.silent.clear();
    for (const { go } of disk.waiting.splice(0)) go();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
  });
  const looks = (...folders: string[]) => Promise.all(folders.map((dir) => networkRepoRefusal(dir)));

  it('holds one question; nothing is started there, and other drives are asked as before', async () => {
    disk.silent.add('Z:');
    disk.files.set('C:\\work\\a.txt', 'a');
    const answers = Promise.all([looks('Z:\\a', 'Z:\\b', 'Z:\\c\\d', 'Z:\\e'), new MetadataCollector().getGitBranch('Z:\\work'), new GitSyncStatusCache().get('Z:\\work'), runGit(['status'], 'Z:\\work')]);
    expect(await networkRepoRefusal('C:\\work')).toBeNull();
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS);
    // The collision watch backs off after a timeout.
    expect(await answers).toEqual([['silent', 'silent', 'silent', 'silent'], undefined, null, expect.objectContaining({ failed: true, timedOut: true })]);
    expect(await looks('Z:\\f', 'Z:\\a')).toEqual(['silent', 'silent']);
    expect(disk.waiting.map((w) => w.path)).toEqual(['Z:\\a']);
    expect(disk.started).toEqual([]);

    // Back again: asked as before, and the questions nobody waits for are not made up for.
    disk.silent.clear();
    disk.asked.length = 0;
    disk.waiting.splice(0)[0].go();
    await vi.advanceTimersByTimeAsync(0);
    expect(disk.asked).toEqual(['Z:\\a']);
    expect(await looks('Z:\\work')).toEqual([null]);
  });

  it('holds one question where git has read the folder before', async () => {
    repository('Z:\\work\\.git', 'main');
    expect(await new GitSyncStatusCache().get('Z:\\work')).toMatchObject({ ahead: 1 });
    disk.silent.add('Z:');
    disk.started.length = 0;
    const answers = Promise.all([1, 2, 3].map(() => new GitSyncStatusCache().get('Z:\\work')));
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS);
    expect(await answers).toEqual([null, null, null]);
    expect(disk.waiting).toHaveLength(1);
    expect(disk.started).toEqual([]);
  });

  it('is told from the drive a link to it is on', async () => {
    disk.links.set('C:\\proj', '\\\\nas\\Team Files\\proj');
    disk.silent.add('\\\\nas');
    disk.files.set('C:\\work\\a.txt', 'a');
    const there = looks('C:\\proj', 'C:\\proj\\src');
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS);
    expect(await there).toEqual(['silent', 'silent']);
    expect(disk.waiting).toHaveLength(1);
    expect(await looks('C:\\work', 'C:\\proj')).toEqual([null, 'silent']);
  });

  it('is told from the drive of a worktree whose repository is on it', async () => {
    work('//nas/Team Files/repo/.git/worktrees/work');
    repository('C:\\repo\\.git', 'main');
    disk.silent.add('\\\\nas');
    const there = looks('C:\\work');
    await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS);
    expect(await there).toEqual(['silent']);
    expect(await looks('C:\\repo', 'C:\\work', 'C:\\repo')).toEqual([null, 'silent', null]);
    expect(disk.waiting).toHaveLength(1);
  });

  it('is told from one that takes its time', async () => {
    repository('Z:\\repo\\.git', 'main');
    disk.files.set('Z:\\repo\\a\\b\\c\\d\\e\\f.txt', '');
    disk.slow.set('Z:', 50);
    const answers = looks(...['a', 'a\\b', 'a\\b\\c', 'a\\b\\c\\d\\e'].map((dir) => `Z:\\repo\\${dir}`));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await answers).toEqual([null, null, null, null]);
  });
});

describe('every other repository is read as before', () => {
  const branch = async (cwd: string) => {
    const said = [];
    for (const daemon of [true, false]) said.push((await seen(cwd, daemon)).events);
    expect(said[1]).toEqual(said[0]);
    return said[0];
  };

  it('a worktree, named absolutely or by a relative path', async () => {
    disk.files.set('C:\\repo\\.git\\worktrees\\work\\HEAD', 'ref: refs/heads/feature\n');
    disk.files.set('C:\\server\\share\\.git\\worktrees\\work\\HEAD', 'ref: refs/heads/local\n');
    for (const [gitdir, name] of [
      ['C:/repo/.git/worktrees/work', 'feature'],
      ['../repo/.git/worktrees/work', 'feature'],
      // C:\server\share, a folder on this machine.
      ['../../../..//server/share/.git/worktrees/work', 'local'],
    ]) {
      work(gitdir);
      expect(await branch('C:\\work')).toEqual([{ sessionId: 'p', branch: name, isWorktree: true }]);
      expect(await networkRepoRefusal('C:\\work')).toBeNull();
    }
    expect(askedOffDrives()).toEqual([]);
    // The drives are asked for only where a file names an address.
    expect(disk.listed).toBe(0);
  });

  it('a worktree whose repository is inside WSL', async () => {
    for (const share of ['//wsl.localhost/Ubuntu', '//wsl$/Ubuntu']) {
      work(`${share}/home/me/repo/.git/worktrees/work`);
      disk.files.set(`${share.replace(/\//g, '\\')}\\home\\me\\repo\\.git\\worktrees\\work\\HEAD`, 'ref: refs/heads/linux\n');
      expect(await branch('C:\\work')).toEqual([{ sessionId: 'p', branch: 'linux', isWorktree: true }]);
      expect(await networkRepoRefusal('C:\\work')).toBeNull();
    }
  });

  // Git for Windows writes the real path of a mapped drive, which is its share.
  for (const [where, worktree] of [['on a local drive', 'C:\\work'], ['on the same drive', 'Z:\\work'], ['on another share of that server', 'Y:\\work']]) {
    it(`a worktree ${where} of a repository on a mapped drive`, async () => {
      drives({ Z: '\\\\Server\\share', N: '\\\\nas\\Team Files' });
      disk.files.set(`${worktree}\\.git`, 'gitdir: //server/share/repo/.git/worktrees/work\n');
      repository('\\\\server\\share\\repo\\.git', 'main');
      const gitDir = '\\\\server\\share\\repo\\.git\\worktrees\\work';
      disk.files.set(`${gitDir}\\HEAD`, 'ref: refs/heads/feature\n');
      disk.files.set(`${gitDir}\\commondir`, '../..\n');
      // A bot starts there at once.
      expect(readWorktreeGitFacts(worktree)).toMatchObject({ ownBranch: 'feature', isLinkedWorktree: true });
      forgetServers();
      expect(await branch(worktree)).toEqual([{ sessionId: 'p', branch: 'feature', isWorktree: true }]);
      expect(await networkRepoRefusal(worktree)).toBeNull();
      expect(await new GitSyncStatusCache().get(worktree)).toMatchObject({ ahead: 1 });
      expect(await runGit(['rev-parse', 'HEAD'], worktree)).toMatchObject({ failed: false });
      // A leftover folder is judged by its git dir.
      expect(await leftoverGitEntry(worktree)).toMatch(/live checkout/);
    });
  }

  it('a worktree that is on the server itself, by a link or a drive that `net use` does not list', async () => {
    drives({});
    disk.links.set('C:\\proj', '\\\\nas\\Team Files\\proj');
    disk.mapped.set('Y:', '\\\\nas\\Team Files\\proj');
    for (const at of ['\\\\nas\\Team Files\\proj', 'Y:']) disk.files.set(`${at}\\work\\.git`, 'gitdir: //nas/Team Files/repo/.git/worktrees/work\n');
    repository('\\\\nas\\Team Files\\repo\\.git\\worktrees\\work', 'feature');
    for (const cwd of ['C:\\proj\\work', 'Y:\\work']) {
      expect(await branch(cwd)).toEqual([{ sessionId: 'p', branch: 'feature', isWorktree: true }]);
      expect(await networkRepoRefusal(cwd)).toBeNull();
    }
    expect(disk.listed).toBe(0);
  });

  it('a bot starts right after its drive was mapped', () => {
    drives({ N: '\\\\nas\\Team Files' });
    disk.files.set('C:\\work\\.git', 'gitdir: //server/share/repo/.git\n');
    repository('\\\\server\\share\\repo\\.git', 'main');
    expect(() => readWorktreeGitFacts('C:\\work')).toThrow(/network address/);
    disk.drives = 'OK           Z:        \\\\server\\share            Microsoft Windows Network\r\n';
    expect(readWorktreeGitFacts('C:\\work')).toMatchObject({ ownBranch: 'main' });
  });

  it('reads the servers from what `net use` prints, in any language', () => {
    drives({ Z: '\\\\Server\\share', N: '\\\\nas.example.org\\Team Files\\A longer folder name' });
    expect([...serversIn(disk.drives ?? '')]).toEqual(['server', 'nas.example.org']);
    expect([...serversIn('Nicht verfügb  Q:        \\\\10.0.0.7\\daten          Microsoft Windows-Netzwerk\r\nOK                     \\\\print\\ipc$   x\r\n')]).toEqual(['10.0.0.7']);
  });

  it('a share mapped to a drive letter, also where only the share\'s own path leads to the repository', async () => {
    disk.mapped.set('Z:', '\\\\server\\share\\work\\part');
    disk.files.set('Z:\\src\\a.txt', 'a');
    repository('Z:\\repo\\.git', 'mapped');
    expect(await branch('Z:\\repo')).toEqual([{ sessionId: 'p', branch: 'mapped', isWorktree: false }]);
    // The drive starts inside a worktree: its .git file lies above Z:\, on the share.
    disk.files.set('\\\\server\\share\\work\\part\\src\\a.txt', 'a');
    disk.files.set('\\\\server\\share\\work\\.git', 'gitdir: ../repo/.git/worktrees/work\n');
    disk.files.set('\\\\server\\share\\repo\\.git\\worktrees\\work\\HEAD', 'ref: refs/heads/shared\n');
    expect(await branch('Z:\\src')).toEqual([{ sessionId: 'p', branch: 'shared', isWorktree: true }]);
    expect(await networkRepoRefusal('Z:\\src')).toBeNull();
    // Another server than the one the drive is mapped to stays unread.
    disk.files.set('\\\\server\\share\\work\\.git', 'gitdir: //other/share/repo/.git/worktrees/work\n');
    disk.asked.length = 0;
    expect(await branch('Z:\\src')).toEqual([{ sessionId: 'p', branch: null, isWorktree: false }]);
    expect(await networkRepoRefusal('Z:\\src')).toBe('network');
    expect(disk.asked.filter((p) => /other/.test(p))).toEqual([]);
  });

  it('git is still asked where the watcher has no answer', async () => {
    disk.files.set('C:\\bare\\HEAD', 'ref: refs/heads/main\n');
    expect(await new MetadataCollector().getGitBranch('C:\\bare')).toBe('# branch.ab +1 -0');
    expect(await new GitSyncStatusCache().get('C:\\bare')).toMatchObject({ dirty: 0, ahead: 1 });
    // The branch; the repository's filters, in two; the counts.
    expect(disk.started).toEqual(['git', 'git', 'git', 'git']);
  });

  it('git is asked for the branch of a repository in the reftable format', () => {
    expect(parseHead('ref: refs/heads/.invalid\n')).toBeNull();
  });
});

describe('whether a drive that a pane is in does not answer', () => {
  /** The drives in `silent` answer nothing until the returned function is called. */
  const goSilent = (...silent: string[]) => {
    for (const s of silent) disk.silent.add(s);
    return async () => {
      disk.silent.clear();
      for (const { go } of disk.waiting.splice(0)) go();
      await vi.waitFor(async () => { if (await silentDriveOf(silent.map((s) => `${s}\\x`))) throw new Error('not back yet'); }, { timeout: 5_000 });
    };
  };

  it('is asked of the drive a link leads to, and holds up no question to the one the link is on', async () => {
    disk.files.set('C:\\work\\src\\a.txt', 'a');
    disk.files.set('Z:\\repo\\a.txt', 'a');
    disk.links.set('C:\\work\\nas', 'Z:\\repo');
    expect(await silentDriveOf(['C:\\work\\nas', 'C:\\work\\src'])).toBeNull();
    const back = goSilent('Z:');
    expect(await silentDriveOf(['C:\\work\\nas', 'C:\\work\\src'])).toBe('Z:');
    expect(await networkRepoRefusal('C:\\work\\src')).toBeNull();
    // One question is open, however many folders are on that drive and however often it is asked.
    expect(await silentDriveOf(['Z:\\repo', 'z:\\other', 'Z:\\'])).toBe('Z:');
    expect(disk.waiting).toHaveLength(1);
    await back();
    expect(await silentDriveOf(['C:\\work\\nas'])).toBeNull();
  });

  it('is asked of a drive itself when a pane is at its top', async () => {
    disk.files.set('Z:\\a.txt', 'a');
    const back = goSilent('Z:');
    expect(await silentDriveOf(['z:\\'])).toBe('Z:');
    await back();
  });

  it('is known after five seconds, also while one that takes its time still answers question after question', async () => {
    for (const drive of ['D:', 'E:']) {
      disk.files.set(`${drive}\\a\\b\\c\\d\\e\\f\\a.txt`, 'a');
      disk.slow.set(drive, SILENT_DRIVE_MS - 500);
    }
    disk.files.set('Z:\\repo\\a.txt', 'a');
    disk.silent.add('Z:');
    vi.useFakeTimers();
    try {
      const answered: Array<string | null> = [];
      const look = async (...folders: string[]) => { answered.push(await silentDriveOf(folders)); };
      void look('D:\\a\\b\\c\\d\\e\\f');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(answered).toEqual([null]);
      void look('E:\\a\\b\\c\\d\\e\\f', 'Z:\\repo');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(answered).toEqual([null, 'Z:']);
      disk.silent.clear();
      for (const { go } of disk.waiting.splice(0)) go();
      await vi.advanceTimersByTimeAsync(60_000);
    } finally { vi.useRealTimers(); }
  });

  it('is never asked of an address, a WSL share or a Linux folder', async () => {
    disk.files.set('C:\\work\\src\\a.txt', 'a');
    disk.links.set('C:\\work\\nas', '\\\\elsewhere\\share');
    const folders = ['C:\\work\\nas', '\\\\nas\\Team Files\\repo', '//nas/team', '\\\\wsl.localhost\\Ubuntu\\home', '\\\\?\\C:\\repo', '/home/u/app', '~\\app', 'path'];
    disk.silent.add('\\\\');
    expect(await silentDriveOf(folders)).toBeNull();
    disk.silent.clear();
    expect(askedOffDrives()).toEqual([]);
  });
});
