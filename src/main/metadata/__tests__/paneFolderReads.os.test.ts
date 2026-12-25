import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What wmux reads of a pane's folder on its own (branch, change counts there
 * and in Fleet, files two worktrees both change, the Git page), with real git: the person's
 * settings apply, the repository's own programs are not used. Each of them
 * leaves a mark here, and is first shown to run under a plain git command. The
 * phone's diff, which has tests of its own, is here for the settings it shares.
 */
vi.mock('electron', () => ({ ipcMain: {} }));

import { collectSessionDiff, createGitRunner } from '../../../daemon/web/sessionDiff';
import { SessionGitController } from '../../../daemon/web/sessionGit';
import { GitSyncStatusCache } from '../GitSyncStatusCache';
import { MetadataCollector } from '../MetadataCollector';
import { ShipActions } from '../../git/shipActions';
import { SiblingCollisionWatcher, runGit } from '../../git/siblingCollision';
import { readDiff, readDiffSummary, readUncommittedCount } from '../../ipc/handlers/diff.handler';
import type { SiblingCollisionSnapshot } from '../../../shared/siblingCollision';
import { execInPaneFolder } from '../paneFolderExec';

// The long name, as git prints it.
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-reads-')));
/** Where the person's git settings are, from before the first read on: getExecEnv() keeps what it saw first. */
const personal = { dir: home, config: path.join(home, 'gitconfig') };
fs.writeFileSync(personal.config, '');
process.env.GIT_CONFIG_GLOBAL = personal.config;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const MARK = path.join(personal.dir, 'mark').split(path.sep).join('/');
/** Shell commands: one that only leaves the mark, and one that hands its input on as well. */
const MARKS = `echo ran >> '${MARK}'; :`;
const FILTERS = `echo ran >> '${MARK}'; cat`;
const STATUS = ['status', '--porcelain'];
const DIFF = ['diff', 'HEAD', '--shortstat'];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
/** A plain git command; only what it starts matters, not whether it succeeds. */
const plainly = (cwd: string, args: string[]) => { spawnSync('git', args, { cwd, stdio: 'ignore' }); };
const setPersonal = (text: string) => fs.writeFileSync(personal.config, text);
/** Whether a program ran since the last look. */
const ran = (): boolean => {
  const yes = fs.existsSync(MARK);
  fs.rmSync(MARK, { force: true });
  return yes;
};
const counts = (cwd: string) => new GitSyncStatusCache().get(cwd);
/** Fleet's counts of what a task changed, in the same words. */
const fleetCounts = async (cwd: string) => {
  const r = await readDiffSummary(cwd, '');
  return r.ok && !r.unchanged ? { dirty: r.files, added: r.additions, removed: r.deletions } : null;
};
const shipStatus = async (cwd: string, ask?: boolean) => {
  const r = await new ShipActions(undefined, async () => null).status(cwd, ask);
  return r.ok ? r.status : null;
};
/** The Git page: changed files as the ship button and the row count them, and the files of the diff; null where there is no answer. */
const page = async (cwd: string) => {
  const [ship, row, diff] = [await shipStatus(cwd), await readUncommittedCount(cwd), await readDiff(cwd, '', 'workspace')];
  return { ship: ship?.dirty ?? null, row: row.ok ? row.files : null, diff: diff.ok ? diff.numstat.map((n) => n.path) : null };
};
/** The files the phone's diff has lines for; null when it has no answer. */
const phoneDiff = async (cwd: string): Promise<string[] | null> => {
  const answer = await collectSessionDiff(cwd, createGitRunner());
  return answer.ok ? [...answer.diff.patch.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]) : null;
};

let n = 0;
/** A repository with one changed file (one line added) and one that was only touched. */
function repository(): string {
  const dir = path.join(personal.dir, `repo-${++n}`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main', '.');
  git(dir, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'changed.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, 'touched.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  fs.appendFileSync(path.join(dir, 'changed.txt'), 'two\n');
  touch(dir);
  return dir;
}
let clock = Date.now() + 3_600_000;
/** Gives the unchanged file a new date, so git reads it again to compare. */
function touch(dir: string): void {
  clock += 60_000;
  fs.utimesSync(path.join(dir, 'touched.txt'), new Date(clock), new Date(clock));
}
const RIGHT = { dirty: 1, added: 1, removed: 0 };

beforeEach(() => { setPersonal(''); ran(); });
afterAll(() => { fs.rmSync(personal.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

/** The repository's own programs; `set` writes them with `config`. */
const PROGRAMS: Array<{ name: string; set: (dir: string, config: (key: string, value: string) => void) => void; plain: string[]; result?: object }> = [
  { name: 'a file system monitor', set: (_dir, config) => config('core.fsmonitor', MARKS), plain: STATUS },
  { name: 'a content filter', set: (dir, config) => { attributes(dir, 'x'); config('filter.x.clean', FILTERS); config('filter.x.required', 'true'); }, plain: STATUS },
  { name: 'a content filter that keeps running', set: (dir, config) => { attributes(dir, 'x'); config('filter.x.process', MARKS); }, plain: STATUS },
  { name: 'a content filter, second case', set: (dir, config) => { attributes(dir, 'My.Own'); config('filter.My.Own.clean', FILTERS); }, plain: DIFF },
  { name: 'a content filter, third case', set: (dir, config) => { attributes(dir, ''); config('filter..clean', FILTERS); }, plain: STATUS },
  // Not one `-c` can switch off: there are no counts.
  { name: 'a content filter, fourth case', set: (dir, config) => { attributes(dir, 'x.clean=y'); config('filter.x.clean=y.clean', FILTERS); }, plain: STATUS, result: undefined },
];
/** Not .gitattributes: the repository's status stays the same. */
function attributes(dir: string, name: string, attribute = 'filter'): void {
  const file = path.resolve(dir, git(dir, 'rev-parse', '--git-path', 'info/attributes').trim());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `*.txt ${attribute}=${name}\n`);
}

describe('the branch and change counts of a pane\'s folder', () => {
  for (const program of PROGRAMS) {
    const expected = 'result' in program ? null : expect.objectContaining(RIGHT);

    it(`use none of the repository's own: ${program.name}`, async () => {
      const dir = repository();
      program.set(dir, (key, value) => git(dir, 'config', key, value));
      plainly(dir, program.plain);
      expect(ran()).toBe(true);
      touch(dir);
      expect(await counts(dir)).toEqual(expected);
      expect(await fleetCounts(dir)).toEqual(expected);
      expect(await page(dir)).toEqual('result' in program ? { ship: null, row: null, diff: null } : { ship: 1, row: 1, diff: ['changed.txt'] });
      expect(await new MetadataCollector().getGitBranch(dir)).toBe('main');
      expect((await runGit(['status', '--porcelain'], dir)).failed).toBe('result' in program);
      expect(ran()).toBe(false);
    });

    it(`wherever its settings are kept: ${program.name}`, async () => {
      const main = repository();
      git(main, 'config', 'extensions.worktreeConfig', 'true');
      const worktree = path.join(personal.dir, `worktree-${n}`);
      git(main, 'worktree', 'add', '-q', '-b', 'side', worktree);
      fs.appendFileSync(path.join(worktree, 'changed.txt'), 'two\n');
      program.set(worktree, (key, value) => git(worktree, 'config', '--worktree', key, value));
      touch(worktree);
      plainly(worktree, program.plain);
      expect(ran()).toBe(true);
      touch(worktree);
      expect(await counts(worktree)).toEqual(expected);
      expect(ran()).toBe(false);

      const dir = repository();
      git(dir, 'config', 'include.path', '../more.cfg');
      program.set(dir, (key, value) => git(dir, 'config', '--file', 'more.cfg', key, value));
      fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), 'more.cfg\n');
      plainly(dir, program.plain);
      expect(ran()).toBe(true);
      touch(dir);
      expect(await counts(dir)).toEqual(expected);
      expect(ran()).toBe(false);
    });
  }

  it('leave the index as it is', async () => {
    const dir = repository();
    fs.writeFileSync(path.join(dir, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\n${MARKS}\n`, { mode: 0o755 });
    plainly(dir, DIFF);
    expect(ran()).toBe(true);
    touch(dir);
    const index = fs.readFileSync(path.join(dir, '.git', 'index'));
    expect(await counts(dir)).toMatchObject(RIGHT);
    expect(await fleetCounts(dir)).toEqual(RIGHT);
    expect(await page(dir)).toEqual({ ship: 1, row: 1, diff: ['changed.txt'] });
    expect(await phoneDiff(dir)).toEqual(['changed.txt']);
    expect(ran()).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.git', 'index')).equals(index)).toBe(true);
  });

  /** Two worktrees of one repository, `text` committed to changed.txt in each. */
  function siblings(...texts: [string, string]): [string, string] {
    const dir = repository();
    git(dir, 'commit', '-q', '-am', 'both start here');
    const other = path.join(personal.dir, `other-${n}`);
    git(dir, 'worktree', 'add', '-q', '-b', 'other', other);
    [dir, other].forEach((at, i) => {
      fs.writeFileSync(path.join(at, 'changed.txt'), texts[i]);
      git(at, 'commit', '-q', '-am', `change ${i}`);
    });
    return [dir, other];
  }
  /** What the check for files both change says of the first of them. */
  async function collisions(cwds: string[]): Promise<Array<{ conflicts: string[]; overlaps: string[] }>> {
    const seen: SiblingCollisionSnapshot[] = [];
    const watcher = new SiblingCollisionWatcher({ emit: (snapshot) => seen.push(snapshot), setTimer: (fn) => { fn(); return null; } });
    watcher.configure({ enabled: true, cwds, intervalMs: 60_000 });
    await vi.waitFor(() => { if (!seen.length) throw new Error('no answer yet'); }, { timeout: 30_000 });
    watcher.dispose();
    return (seen[0].byCwd[cwds[0]]?.peers ?? []).map(({ conflicts, overlaps }) => ({ conflicts, overlaps }));
  }

  it('find the same conflicts with git\'s own text merge', async () => {
    const both = [['here\ntwo\n', 'there\ntwo\n'], ['here\0\n', 'there\0\n']] as Array<[string, string]>;
    for (const texts of both) {
      for (const name of ['x', '']) {
        const cwds = siblings(...texts);
        attributes(cwds[0], name, 'merge');
        git(cwds[0], 'config', `merge.${name}.driver`, `echo ran >> '${MARK}'; true`);
        plainly(cwds[0], ['merge-tree', '--write-tree', 'main', 'other']);
        expect(ran()).toBe(true);
        expect(await collisions(cwds)).toEqual([{ conflicts: ['changed.txt'], overlaps: [] }]);
        expect(ran()).toBe(false);
      }
    }
  });

  it('keep a driver that settles a file by itself', async () => {
    const cwds = siblings('here\ntwo\n', 'there\ntwo\n');
    attributes(cwds[0], 'ours', 'merge');
    git(cwds[0], 'config', 'merge.ours.driver', 'true');
    expect(await collisions(cwds)).toEqual([]);
  });

  it('merge the files as they are committed', async () => {
    const renormalize = '[merge]\n\trenormalize = true\n';
    const filter = `[filter "mine"]\n\tclean = cat\n\tsmudge = "${FILTERS}"\n`;
    for (const theirs of [filter, filter + renormalize]) {
      setPersonal(theirs);
      const cwds = siblings('here\ntwo\n', 'there\ntwo\n');
      attributes(cwds[0], 'mine');
      if (theirs === filter) git(cwds[0], 'config', 'merge.renormalize', 'true');
      ran();
      plainly(cwds[0], ['merge-tree', '--write-tree', 'main', 'other']);
      expect(ran()).toBe(true);
      expect(await collisions(cwds)).toEqual([{ conflicts: ['changed.txt'], overlaps: [] }]);
      expect(ran()).toBe(false);
    }
  });

  it('count a binary file once it changed, not for a new date', async () => {
    const dir = repository();
    // No file on Windows has a quote mark in its name.
    const pictures = ['그림.bin', ...(process.platform === 'win32' ? [] : ['a "b".bin'])];
    for (const name of ['same.bin', 'later.bin', ...pictures]) fs.writeFileSync(path.join(dir, name), 'a\0b');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'pictures');
    const task = path.join(personal.dir, `task-${n}`);
    git(dir, 'worktree', 'add', '-q', '-b', 'task', task);
    const change = (name: string) => fs.writeFileSync(path.join(task, name), 'c\0d');
    const touchPicture = () => fs.utimesSync(path.join(task, 'same.bin'), new Date(clock), new Date(clock += 60_000));
    touchPicture();
    expect(await fleetCounts(task)).toEqual({ dirty: 0, added: 0, removed: 0 });
    expect(await page(task)).toEqual({ ship: 0, row: 0, diff: [] });
    change('later.bin');
    git(task, 'commit', '-q', '-am', 'one more');
    pictures.forEach(change);
    touchPicture();
    expect(await fleetCounts(task)).toEqual({ dirty: 1 + pictures.length, added: 0, removed: 0 });
    expect(await page(task)).toMatchObject({ ship: pictures.length, row: pictures.length, diff: { length: pictures.length } });
  });

  it('see a submodule at another commit, and nothing inside it', async () => {
    const dir = repository();
    git(dir, 'commit', '-q', '-am', 'nothing open');
    const library = repository();
    git(library, 'commit', '-q', '-am', 'nothing open');
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'library');
    git(dir, 'commit', '-q', '-m', 'a library');
    const inner = path.join(dir, 'library');
    attributes(inner, 'x');
    git(inner, 'config', 'filter.x.clean', FILTERS);
    // The command decides, not .gitmodules.
    git(dir, 'config', '-f', '.gitmodules', 'submodule.library.ignore', 'none');
    git(dir, 'commit', '-q', '-am', 'look inside');
    touch(inner);
    plainly(dir, STATUS);
    expect(ran()).toBe(true);
    const other = path.join(personal.dir, `other-${n}`);
    git(dir, 'worktree', 'add', '-q', '-b', 'other', other);
    touch(inner);
    expect(await counts(dir)).toMatchObject({ dirty: 0 });
    expect(await fleetCounts(dir)).toEqual({ dirty: 0, added: 0, removed: 0 });
    expect(await page(dir)).toEqual({ ship: 0, row: 0, diff: [] });
    expect(await collisions([dir, other])).toEqual([]);
    expect(ran()).toBe(false);

    fs.appendFileSync(path.join(inner, 'changed.txt'), 'three\n');
    git(inner, 'commit', '-q', '-am', 'another commit');
    ran();
    expect(await counts(dir)).toMatchObject({ dirty: 1, added: 1, removed: 1 });
    expect(await fleetCounts(dir)).toEqual({ dirty: 1, added: 1, removed: 1 });
    expect(await page(dir)).toEqual({ ship: 1, row: 1, diff: ['library'] });
    expect(ran()).toBe(false);

    // A patch has one entry for the library, not its changes, whatever this setting says.
    git(dir, 'config', 'diff.submodule', 'diff');
    git(inner, 'config', '--unset', 'filter.x.clean');
    attributes(inner, 'y', 'diff');
    git(inner, 'config', 'diff.y.textconv', `echo ran >> '${MARK}'; cat`);
    plainly(dir, ['diff']);
    expect(ran()).toBe(true);
    expect(await phoneDiff(dir)).toEqual(['library']);
    expect(ran()).toBe(false);
  });

  it('check no signature', async () => {
    const dir = repository();
    git(dir, 'add', '.');
    const signed = git(dir, 'cat-file', 'commit', 'HEAD').replace(/^committer .*$/m, '$&\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----');
    const made = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: dir, encoding: 'utf8', input: signed }).trim();
    git(dir, 'update-ref', 'HEAD', made);
    git(dir, 'config', 'log.showSignature', 'true');
    // A program and nothing else: git adds the arguments itself.
    const program = path.join(personal.dir, 'check-signature');
    fs.writeFileSync(program, `#!/bin/sh\n${MARKS}\n`, { mode: 0o755 });
    git(dir, 'config', 'gpg.program', program.split(path.sep).join('/'));
    plainly(dir, ['log', '-1', '--format=%s']);
    expect(ran()).toBe(true);
    expect((await new SessionGitController().read(dir)).lastSubject).toBe('first');
    expect((await shipStatus(dir))?.headSubject).toBe('first');
    expect(ran()).toBe(false);
  });

  it('ask the remote nothing before Create PR is pressed', async () => {
    const dir = repository();
    git(dir, 'remote', 'add', 'origin', repository());
    git(dir, 'config', 'remote.origin.uploadpack', `echo ran >> '${MARK}'; git-upload-pack`);
    expect((await shipStatus(dir))?.defaultBranch).toBeUndefined();
    expect(ran()).toBe(false);
    expect((await shipStatus(dir, true))?.defaultBranch).toBe('main');
    expect(ran()).toBe(true);
  });

  /** Makes `dir` a partial clone that lacks the file `spec` names. */
  function without(dir: string, spec: string): void {
    git(dir, 'config', 'core.repositoryformatversion', '1');
    git(dir, 'config', 'extensions.partialclone', 'origin');
    git(dir, 'config', 'remote.origin.promisor', 'true');
    git(dir, 'config', 'remote.origin.url', repository());
    git(dir, 'config', 'remote.origin.uploadpack', `echo ran >> '${MARK}'; false`);
    git(dir, 'config', 'protocol.file.allow', 'always');
    const blob = git(dir, 'rev-parse', spec).trim();
    fs.rmSync(path.join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
  }

  it('fetch nothing that is missing', async () => {
    const dir = repository();
    without(dir, 'HEAD:changed.txt');
    plainly(dir, DIFF);
    expect(ran()).toBe(true);
    // Without the committed text there is nothing to count lines against.
    const status = await counts(dir);
    expect(status).toMatchObject({ dirty: 1 });
    expect(status?.added).toBeUndefined();
    expect(await fleetCounts(dir)).toBeNull();
    expect(await page(dir)).toEqual({ ship: 1, row: 1, diff: null });
    expect(ran()).toBe(false);
  });

  it('name the files both change where git lacks what they started from', async () => {
    const cwds = siblings('here\ntwo\n', 'there\ntwo\n');
    without(cwds[0], 'HEAD~1:changed.txt');
    plainly(cwds[0], ['merge-tree', '--write-tree', 'main', 'other']);
    expect(ran()).toBe(true);
    expect(await collisions(cwds)).toEqual([{ conflicts: [], overlaps: ['changed.txt'] }]);
    expect(ran()).toBe(false);
  });

  it('use a bare repository only where it is named, and show its branch', async () => {
    const dir = path.join(personal.dir, 'bare.git');
    git(personal.dir, 'init', '-q', '--bare', '-b', 'trunk', dir);
    await expect(execInPaneFolder('git', ['rev-parse', '--git-dir'], { cwd: dir })).rejects.toThrow(/cannot use bare repository/);
    const throughGh = execInPaneFolder(process.execPath, ['-e', 'const r = require("child_process").spawnSync("git", ["remote", "-v"]); process.stdout.write(r.stderr)'], { cwd: dir });
    expect((await throughGh).stdout).toMatch(/cannot use bare repository/);
    expect(await counts(dir)).toBeNull();
    expect(await fleetCounts(dir)).toBeNull();
    // The branch is read from HEAD, without the settings: with these, git would stop.
    fs.writeFileSync(path.join(dir, 'config'), 'no settings');
    expect(() => git(dir, 'symbolic-ref', 'HEAD')).toThrow(/bad config/);
    for (const at of [dir, path.join(dir, 'refs')]) expect(await new MetadataCollector().getGitBranch(at)).toBe('trunk');
  });

  it('use the file system monitor of the person\'s own settings, beside a pane', async () => {
    setPersonal(`[core]\n\tfsmonitor = "${MARKS}"\n`);
    const dir = repository();
    ran();
    expect(await counts(dir)).toMatchObject(RIGHT);
    expect(ran()).toBe(true);
    expect(await fleetCounts(dir)).toEqual(RIGHT);
    expect(await runGit(['status', '--porcelain'], dir)).toMatchObject({ failed: false });
    expect(ran()).toBe(false);
    // The repository's own is not used in its place.
    git(dir, 'config', 'core.fsmonitor', MARKS);
    ran();
    expect(await counts(dir)).toMatchObject(RIGHT);
    expect(ran()).toBe(false);
  });

  it('keep the filters of the person\'s own settings', async () => {
    setPersonal(`[filter "mine"]\n\tclean = "${FILTERS} | tr a-z A-Z | tr A-Z a-z"\n\trequired = true\n`);
    const dir = repository();
    attributes(dir, 'mine');
    touch(dir);
    ran();
    expect(await counts(dir)).toMatchObject(RIGHT);
    expect(ran()).toBe(true);
    // Under the same name, the repository's command gives way to the person's.
    setPersonal('[filter "mine"]\n\tclean = "tr a-z A-Z | tr A-Z a-z"\n\trequired = true\n');
    git(dir, 'config', 'filter.mine.clean', FILTERS);
    touch(dir);
    expect(await counts(dir)).toMatchObject(RIGHT);
    expect(ran()).toBe(false);
  });

  it('count a file saved again by what is committed, unless the person has the filter too', async () => {
    const capitals = 'tr a-z A-Z';
    for (const dirty of [2, 1]) {
      if (dirty === 1) setPersonal(`[filter "x"]\n\tclean = ${capitals}\n`);
      const dir = repository();
      attributes(dir, 'x');
      git(dir, 'config', 'filter.x.clean', capitals);
      touch(dir);
      git(dir, 'commit', '-q', '-m', 'in capitals', 'touched.txt');
      expect(git(dir, 'show', 'HEAD:touched.txt')).toBe('ONE\n');
      touch(dir);
      expect(await counts(dir)).toMatchObject({ dirty });
      expect(await fleetCounts(dir)).toMatchObject({ dirty });
    }
  });

  // On Windows the drive is asked before that (networkRepo.ts).
  it.skipIf(process.platform === 'win32')('ask one thing of a drive that does not answer, however often they are wanted', async () => {
    const [here, away, alsoAway] = [repository(), repository(), repository()];
    // Its files are here, its repository is away.
    const linked = path.join(personal.dir, `linked-${n}`);
    git(away, 'worktree', 'add', '-q', '-b', 'linked', linked);
    let silent = false;
    const open: Array<() => void> = [];
    for (const name of ['stat', 'realpath'] as const) {
      const real = fs.promises[name] as (file: string) => Promise<unknown>;
      vi.spyOn(fs.promises, name).mockImplementation((async (file: string) => {
        const isAway = [away, alsoAway].some((dir) => file === dir || file.startsWith(dir + path.sep));
        if (isAway && silent) await new Promise<void>((resolve) => { open.push(resolve); });
        const answer = await real(file);
        return isAway && name === 'stat' ? Object.assign(answer as fs.Stats, { dev: -1 }) : answer;
      }) as never);
    }
    try {
      const all = () => Promise.all([here, away, alsoAway, linked].map(counts));
      const right = expect.objectContaining(RIGHT);
      const answered = [right, right, right, expect.objectContaining({ dirty: 0 })];
      expect(await all()).toEqual(answered);
      silent = true;
      for (let round = 0; round < 10; round++) expect(await all()).toEqual([right, null, null, null]);
      expect(open).toHaveLength(1);
      silent = false;
      open[0]();
      await vi.waitFor(async () => expect(await all()).toEqual(answered), { timeout: 20_000 });
    } finally {
      vi.restoreAllMocks();
    }
  }, 60_000);
});

describe.skipIf(spawnSync('git', ['lfs', 'version']).status !== 0)('a repository with git-lfs', () => {
  /** A repository whose touched.txt is kept by git-lfs. */
  function lfsRepository(...install: string[]): string {
    const dir = repository();
    git(dir, 'lfs', 'install', ...install);
    fs.writeFileSync(path.join(dir, '.gitattributes'), 'touched.txt filter=lfs diff=lfs merge=lfs -text\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'large files');
    expect(git(dir, 'show', 'HEAD:touched.txt')).toMatch(/^version https:\/\/git-lfs/);
    touch(dir);
    return dir;
  }

  it('shows as clean, set up for the person or for the repository alone', async () => {
    const settings: string[] = [];
    for (const install of [[], ['--local'], ['--local', '--skip-smudge']]) {
      setPersonal('');
      const dir = lfsRepository(...install);
      settings.push(git(dir, 'config', '--show-scope', 'filter.lfs.process').trim());
      expect(await counts(dir)).toMatchObject({ dirty: 0 });
    }
    expect(settings).toEqual(['global\tgit-lfs filter-process', 'local\tgit-lfs filter-process', 'local\tgit-lfs filter-process --skip']);
  });

  it('has no counts where its settings extend git-lfs', async () => {
    const dir = lfsRepository();
    const program = path.join(personal.dir, 'extension');
    fs.writeFileSync(program, `${FILTERS}\n`);
    for (const step of ['clean', 'smudge']) git(dir, 'config', `lfs.extension.x.${step}`, `sh ${program.split(path.sep).join('/')}`);
    git(dir, 'config', 'lfs.extension.x.priority', '0');
    plainly(dir, STATUS);
    expect(ran()).toBe(true);
    touch(dir);
    expect(await counts(dir)).toBeNull();
    expect(ran()).toBe(false);
  });
});
