import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { programArgsIn, repositoryProgramArgs } from '../gitReads';

/** Settings as `git config -z --list --show-scope` prints them. */
const list = (...entries: Array<[scope: string, key: string, value: string]>) => entries.map(([s, k, v]) => `${s}\0${k}\n${v}\0`).join('');
const lfs = (scope: string, flag = ''): Array<[string, string, string]> => [
  [scope, 'filter.lfs.clean', 'git-lfs clean -- %f'],
  [scope, 'filter.lfs.smudge', `git-lfs smudge ${flag}-- %f`],
  [scope, 'filter.lfs.process', `git-lfs filter-process${flag && ' --skip'}`],
  [scope, 'filter.lfs.required', 'true'],
];

describe('repositoryProgramArgs', () => {
  it('is empty for a repository that defines none, whatever the person has', () => {
    expect(repositoryProgramArgs(list(['local', 'core.bare', 'false'], ['system', 'filter.a.clean', 'x'], ['global', 'merge.a.driver', 'x'], ['local', 'merge.conflictstyle', 'diff3'], ...lfs('global')))).toEqual([]);
  });

  it('leaves git-lfs on where it is set up for the repository alone', () => {
    expect(repositoryProgramArgs(list(...lfs('local')))).toEqual([]);
    expect(repositoryProgramArgs(list(...lfs('worktree', '--skip ')))).toEqual([]);
    expect(repositoryProgramArgs(list(['local', 'filter.lfs.clean', 'git-lfs clean %f'], ['local', 'filter.lfs.smudge', 'git-lfs smudge %f']))).toEqual([]);
  });

  it('turns a filter of the repository off, and only that', () => {
    expect(repositoryProgramArgs(list(['local', 'filter.a.B.c.clean', 'x'], ['worktree', 'filter.d.process', 'y'], ['global', 'filter.e.clean', 'z']))).toEqual([
      '-c', 'filter.a.B.c.clean=', '-c', 'filter.a.B.c.required=false',
      '-c', 'filter.d.process=', '-c', 'filter.d.required=false',
    ]);
    expect(repositoryProgramArgs(list(['local', 'filter..clean', 'x'], ['local', 'filter.clean', 'no filter']))).toEqual(['-c', 'filter..clean=', '-c', 'filter..required=false']);
    // Only git-lfs's exact commands count as git-lfs.
    for (const command of ['git-lfs clean -- %f; x', ' git-lfs clean -- %f', './git-lfs clean -- %f', 'git-lfs clean -- %f\nx']) {
      expect(repositoryProgramArgs(list(['local', 'filter.lfs.clean', command]))).toContain('filter.lfs.clean=');
    }
  });

  it('puts the person\'s command back where the repository replaced it', () => {
    expect(repositoryProgramArgs(list(...lfs('global'), ['local', 'filter.lfs.process', 'x']))).toEqual([
      '-c', 'filter.lfs.process=git-lfs filter-process', '-c', 'filter.lfs.required=true',
    ]);
    // git uses no `clean` beside an emptied `process`, so the filter is off as a whole.
    expect(repositoryProgramArgs(list(['global', 'filter.a.clean', 'mine'], ['global', 'filter.a.required', 'true'], ['local', 'filter.a.process', 'x']))).toEqual([
      '-c', 'filter.a.process=', '-c', 'filter.a.required=false',
    ]);
  });

  it('merges as git does without a driver, or as the person set it up', () => {
    expect(repositoryProgramArgs(list(['local', 'merge.a.name', 'mine'], ['local', 'merge.a.driver', 'x'], ['global', 'merge.b.driver', 'mine'], ['worktree', 'merge.b.driver', 'y']))).toEqual([
      '-c', 'merge.a.driver=git merge-file -q %A %O %B || exit 1', '-c', 'merge.b.driver=mine',
    ]);
  });

  it('keeps the driver that is no program', () => {
    expect(repositoryProgramArgs(list(['local', 'merge.ours.driver', 'true'], ['local', 'merge.ours.name', 'keep ours']))).toEqual([]);
    for (const command of ['true ', 'true; x', './true', '']) expect(repositoryProgramArgs(list(['local', 'merge.ours.driver', command]))).toHaveLength(2);
  });

  it('leaves the monitor on that the person set, or that is git\'s own', () => {
    const monitor = (...values: Array<[scope: string, value: string]>) =>
      repositoryProgramArgs(list(...values.map(([scope, value]): [string, string, string] => [scope, 'core.fsmonitor', value]), ['command', 'core.fsmonitor', 'false']));
    expect(monitor(['global', 'mine'])).toEqual(['-c', 'core.fsmonitor=mine']);
    expect(monitor(['system', 'false'], ['local', 'true'])).toEqual(['-c', 'core.fsmonitor=true']);
    // The last one counts, as for git.
    for (const off of [['local', 'x'], ['worktree', 'true; x'], ['local', 'false'], ['local', '']] as Array<[string, string]>) expect(monitor(['global', 'mine'], off)).toEqual([]);
    expect(monitor(['global', 'false'])).toEqual([]);
  });

  it('refuses what a command line cannot replace', () => {
    for (const name of ['filter.a=b.clean', 'filter.a\uFFFD.clean', 'merge.a=b.driver']) expect(() => repositoryProgramArgs(list(['local', name, 'x']))).toThrow();
    expect(() => repositoryProgramArgs(list(['local', 'lfs.Extension.x.clean', 'x']))).toThrow(/lfs\.Extension/);
    expect(repositoryProgramArgs(list(['global', 'filter.a=b.clean', 'x'], ['global', 'lfs.extension.x.clean', 'x']))).toEqual([]);
  });

  it('takes no files that a virtual file system gives', () => {
    for (const scope of ['local', 'worktree', 'global']) {
      expect(() => repositoryProgramArgs(list([scope, 'core.virtualfilesystem', 'x'], ['command', 'core.virtualfilesystem', '']))).toThrow(/core\.virtualfilesystem/);
    }
    // Named but empty, as wmux itself sets it.
    expect(repositoryProgramArgs(list(['local', 'core.virtualfilesystem', ''], ['command', 'core.virtualfilesystem', '']))).toEqual([]);
  });
});

describe('programArgsIn', () => {
  let root: string;
  beforeAll(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-filters-'))); });
  afterAll(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  afterEach(() => { vi.restoreAllMocks(); });

  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const OFF = (name: string) => ['-c', `filter.${name}.clean=`, '-c', `filter.${name}.required=false`];

  it('asks git once, and again only after a change that matters', async () => {
    const repo = path.join(root, 'repo');
    const cwd = path.join(repo, 'src', 'deep');
    fs.mkdirSync(cwd, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main', '.');
    let asked = 0;
    const filters = async () => {
      asked = 0;
      return programArgsIn(cwd, async (args) => { asked++; return git(cwd, ...args); });
    };

    expect(await filters()).toEqual([]);
    expect(asked).toBe(2);
    expect(await filters()).toEqual([]);
    expect(asked).toBe(0);

    // What an agent does all day: new files, the index, commits.
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'a');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    expect(await filters()).toEqual([]);
    expect(asked).toBe(0);

    git(repo, 'config', 'filter.x.clean', 'cat');
    expect(await filters()).toEqual(OFF('x'));
    expect(asked).toBe(2);
    expect(await filters()).toEqual(OFF('x'));
    expect(asked).toBe(0);

    // A repository of its own between the folder and the one that was found.
    git(path.join(repo, 'src'), 'init', '-q', '-b', 'main', '.');
    git(path.join(repo, 'src'), 'config', 'filter.y.clean', 'cat');
    expect(await filters()).toEqual(OFF('y'));

    // A folder that only now becomes a repository.
    const half = path.join(cwd, '.git');
    git(cwd, 'init', '-q', '-b', 'main', '.');
    git(cwd, 'config', 'filter.z.clean', 'cat');
    fs.renameSync(path.join(half, 'HEAD'), path.join(half, 'HEAD.away'));
    expect(await filters()).toEqual(OFF('y'));
    fs.renameSync(path.join(half, 'HEAD.away'), path.join(half, 'HEAD'));
    expect(await filters()).toEqual(OFF('z'));

    // An included file can change without the settings that include it.
    git(cwd, 'config', 'include.path', 'more.cfg');
    fs.writeFileSync(path.join(half, 'more.cfg'), '');
    expect(await filters()).toEqual(OFF('z'));
    fs.writeFileSync(path.join(half, 'more.cfg'), '[filter "more"]\n\tclean = cat\n');
    expect(await filters()).toEqual([...OFF('z'), ...OFF('more')]);
  });

  it('sees the folder itself become a repository', async () => {
    const repo = path.join(root, 'outer');
    const cwd = path.join(repo, 'inner');
    for (const dir of [cwd, path.join(root, 'made')]) {
      fs.mkdirSync(dir, { recursive: true });
      git(dir, 'init', '-q', '-b', 'main', ...(dir === cwd ? [repo] : ['--bare', '.']));
    }
    const filters = () => programArgsIn(cwd, async (args) => git(cwd, '-c', 'safe.bareRepository=all', ...args));
    expect(await filters()).toEqual([]);
    git(path.join(root, 'made'), 'config', 'filter.x.clean', 'cat');
    fs.cpSync(path.join(root, 'made'), cwd, { recursive: true });
    expect(await filters()).toEqual(OFF('x'));
  });

  it.skipIf(process.platform === 'win32')('sees a change in a folder with a line break in its name', async () => {
    const cwd = path.join(root, 'two\nlines');
    fs.mkdirSync(cwd);
    git(cwd, 'init', '-q', '.');
    const filters = () => programArgsIn(cwd, async (args) => git(cwd, ...args));
    expect(await filters()).toEqual([]);
    git(cwd, 'config', 'filter.x.clean', 'cat');
    expect(await filters()).toEqual(OFF('x'));
  });

  it('sees the settings of a worktree appear', async () => {
    const repo = path.join(root, 'main');
    const worktree = path.join(root, 'worktree');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main', '.');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
    git(repo, 'config', 'extensions.worktreeConfig', 'true');
    git(repo, 'worktree', 'add', '-q', '-b', 'side', worktree);
    const filters = () => programArgsIn(worktree, async (args) => git(worktree, ...args));
    expect(await filters()).toEqual([]);
    git(worktree, 'config', '--worktree', 'filter.x.clean', 'cat');
    expect(await filters()).toEqual(OFF('x'));
    git(repo, 'config', 'filter.y.clean', 'cat');
    expect(await filters()).toEqual([...OFF('y'), ...OFF('x')]);
  });

  it('looks again after a while where it holds a setting of the person\'s', async () => {
    const cwd = path.join(root, 'theirs');
    fs.mkdirSync(cwd);
    git(cwd, 'init', '-q', '.');
    let mine: string[] = [];
    let asked = 0;
    const filters = () => programArgsIn(cwd, async (args) => { asked++; return git(cwd, ...mine.flatMap((s) => ['-c', s]), ...args); });
    const now = vi.spyOn(performance, 'now');
    const after = (minutes: number) => { now.mockReturnValue(minutes * 60_000); };

    after(0);
    expect(await filters()).toEqual([]);
    after(24 * 60);
    expect(await filters()).toEqual([]);
    expect(asked).toBe(2);

    git(cwd, 'config', 'filter.x.clean', 'cat');
    expect(await filters()).toEqual(OFF('x'));
    mine = ['filter.x.clean=sort'];
    after(24 * 60 + 4);
    expect(await filters()).toEqual(OFF('x'));
    after(24 * 60 + 5);
    expect(await filters()).toEqual(['-c', 'filter.x.clean=sort', '-c', 'filter.x.required=false']);
  });

  it('takes every setting for the repository\'s where git does not tell', async () => {
    const cwd = path.join(root, 'old-git');
    fs.mkdirSync(cwd);
    git(cwd, 'init', '-q', '.');
    git(cwd, 'config', 'filter.x.clean', 'cat');
    // As git before 2.26 ends: a usage error.
    const old = (code: number) => async (args: string[]) => {
      if (args.includes('--show-scope')) throw Object.assign(new Error('unknown option'), { code });
      return git(cwd, '-c', 'filter.mine.clean=cat', ...args);
    };
    expect(await programArgsIn(cwd, old(129))).toEqual([...OFF('x'), ...OFF('mine')]);
    git(cwd, 'config', 'filter.y.clean', 'cat');
    await expect(programArgsIn(cwd, old(128))).rejects.toThrow('unknown option');
  });

  it('starts no second git in a folder where one does not come back', async () => {
    const cwd = path.join(root, 'hanging');
    fs.mkdirSync(cwd);
    git(cwd, 'init', '-q', '.');
    let started = 0;
    let come: () => void = () => undefined;
    const back = new Promise<void>((resolve) => { come = resolve; });
    const filters = () => programArgsIn(cwd, async (args) => { started++; await back; return git(cwd, ...args); });
    const callers = [filters(), filters(), filters()];
    expect(started).toBe(1);
    come();
    expect(await Promise.all(callers)).toEqual([[], [], []]);
    expect(started).toBe(2);
    // The next look is one of its own.
    git(cwd, 'config', 'filter.x.clean', 'cat');
    expect(await filters()).toEqual(OFF('x'));
  });

  it('fails where git fails', async () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    await expect(programArgsIn(plain, async () => { throw new Error('not a git repository'); })).rejects.toThrow('not a git repository');
  });
});
