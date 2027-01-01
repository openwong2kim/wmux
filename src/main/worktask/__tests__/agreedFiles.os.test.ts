// The push check of a task started with `files`, over real repositories: what
// the branch changed is the net difference from the default branch as the
// remote has it, whatever the task repository's own refs say.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TASK_PUSH_TIMEOUT_MS, defaultGit, pushTaskBranch, type TaskPushGit } from '../taskPush';
import { AGREED_FILES_FETCH_MS } from '../agreedFiles';
import type { LedgerChangedFiles } from '../../../shared/ledger';
import { trackedTempDir } from '../../../test-utils/trackedTempDir';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim();

let root: string;
let origin: string;
let repo: string;
let work: string;
let base: string;

function put(dir: string, files: Record<string, string | null>, message = 'work'): string {
  for (const [name, text] of Object.entries(files)) {
    const p = path.join(dir, name);
    if (text === null) fs.rmSync(p);
    else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
    }
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A commit on the remote's main that the task repository has not seen. */
function onMain(files: Record<string, string | null>): string {
  const other = path.join(root, 'other');
  if (!fs.existsSync(other)) git(root, 'clone', '-q', origin, other);
  git(other, 'pull', '-q', 'origin', 'main');
  const sha = put(other, files, 'on main');
  git(other, 'push', '-q', 'origin', 'HEAD:main');
  return sha;
}

function mergeMain(): void {
  git(work, 'fetch', '-q', 'origin', 'main');
  git(work, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
}

/** Ubuntu 22.04's git, as far as main can tell: no `merge-tree --write-tree`. */
const oldGit: TaskPushGit = (args, ...rest) => {
  if (args.includes('merge-tree')) return Promise.resolve({ code: 129, stdout: '', stderr: 'usage: git merge-tree <base-tree> <branch1> <branch2>' });
  return args[args.length - 1] === '--version' ? Promise.resolve({ code: 0, stdout: 'git version 2.34.1\n', stderr: '' }) : defaultGit(args, ...rest);
};
let gitHere: TaskPushGit = defaultGit;

const found: LedgerChangedFiles[] = [];
const push = (files: string[] | null, over: { baseOid?: string; ended?: boolean; ownerRead?: boolean; git?: TaskPushGit; tell?: boolean } = {}) => pushTaskBranch({
  worktreePath: work, branch: 'wtask/one', defaultBranches: [], noHooksDir: path.join(root, 'no-hooks'),
  gitCommonDir: fs.realpathSync.native(path.join(repo, '.git')), gitWorktreeDir: fs.realpathSync.native(git(work, 'rev-parse', '--path-format=absolute', '--git-dir')),
  relayRoot: path.join(root, 'relay'), taskId: 'wtask-1',
  ...(over.tell ? { changedFiles: { baseOid: over.baseOid ?? base, record: (c: LedgerChangedFiles) => { found.push(c); } } } : {}),
  ...(files ? { agreedFiles: { files, baseOid: over.baseOid ?? base, ...(over.ended ? { ended: true } : {}), ...(over.ownerRead ? { ownerRead: true } : {}) } } : {}),
}, over.git ?? gitHere, { protocols: ['https', 'ssh', 'file'] });

const pushed = (): string => git(origin, 'for-each-ref', '--format=%(objectname)', 'refs/heads/wtask/one');

const refusedFor = (...outsideFiles: string[]) => ({ ok: false, reason: 'outside-files', outsideFiles });

beforeEach(() => {
  found.length = 0;
  root = fs.realpathSync(trackedTempDir('wmux-agreed-files-'));
  origin = path.join(root, 'origin.git');
  repo = path.join(root, 'repo');
  work = path.join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  base = put(repo, { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n', 'lib/c.ts': 'c\nc\nc\nc\n', 'package.json': '{}\n', 'changelog.d/1.md': 'one\n' }, 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'worktree', 'add', '-q', '-b', 'wtask/one', work);
});

describe.each([['this git', defaultGit], ['a git with no merge-tree --write-tree', oldGit]])('the push of a task started with files, %s', (_name, which) => {
  beforeEach(() => {
    gitHere = which;
  });

  it('goes when everything is inside, and is refused with the paths and the way on when something is not', async () => {
    put(work, { 'src/a.ts': 'A\n', 'src/new/n.ts': 'n\n' });
    expect(await push(['src'])).toMatchObject({ ok: true });
    const before = pushed();
    put(work, { 'lib/c.ts': 'C\n' });
    const r = await push(['src']);
    expect(r).toMatchObject(refusedFor('lib/c.ts'));
    const error = (r as { error: string }).error;
    for (const said of ['may change only src,', 'lib/c.ts', base.slice(0, 12), 'input_required', '"add files: path, path"', 'worker_message', 'Create PR', 'no bot or worker']) expect(error).toContain(said);
    expect(pushed()).toBe(before);
    // An ended task takes no status: its worker is resumed with the line.
    const ended = (await push(['src'], { ended: true })) as { error: string };
    expect(ended.error).toMatch(/end the turn.*worker_resume.*"add files: path, path"/);
    expect(ended.error).not.toContain('input_required');
    // A list the owner read: the line is not offered, the ways that work are.
    for (const over of [{ ownerRead: true }, { ownerRead: true, ended: true }]) {
      const read = (await push(['src'], over)) as { error: string };
      expect(read.error).toMatch(/Take those changes out.*neither you nor the bot can add to it.*Create PR/);
      expect(read.error).not.toContain('add files:');
    }
    // Allowed since, or with no list: the same commit goes.
    expect(await push(['src', 'lib/*.ts'])).toMatchObject({ ok: true });
    expect(pushed()).toBe(git(work, 'rev-parse', 'HEAD'));
  });

  it('no list, or one for the whole repository, compares nothing', async () => {
    put(work, { 'lib/c.ts': 'C\n' });
    const calls: string[][] = [];
    const spy: TaskPushGit = (args, ...rest) => {
      calls.push(args);
      return gitHere(args, ...rest);
    };
    expect(await push(null, { git: spy })).toMatchObject({ ok: true });
    expect(await push(['.'], { git: spy })).toMatchObject({ ok: true });
    expect(calls.some((a) => a.includes('fetch') || a.includes('diff-tree'))).toBe(false);
  });

  it('tells what the branch changed against main: with the check, refused or not, and after the push without one', async () => {
    onMain({ 'main-only.ts': 'x\n' });
    const sha = put(work, { 'src/new-a.ts': 'a\n', 'other.ts': 'o\n' });
    expect(await push(['src'], { tell: true })).toMatchObject(refusedFor('other.ts'));
    const both = { headSha: sha, count: 2, paths: ['other.ts', 'src/new-a.ts'] };
    expect(found).toEqual([{ ...both, outsideCount: 1, outside: ['other.ts'] }]);
    expect(await push(['src', 'other.ts'], { tell: true })).toMatchObject({ ok: true });
    expect(found[1]).toEqual({ ...both, outsideCount: 0, outside: [] });
    const next = put(work, { 'src/new-b.ts': 'b\n' });
    expect(await push(null, { tell: true })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(found).toHaveLength(3), 10_000);
    expect(found[2]).toEqual({ headSha: next, count: 3, paths: ['other.ts', 'src/new-a.ts', 'src/new-b.ts'], outsideCount: 0, outside: [] });
  });

  it('without a list, a comparison that fails records nothing, and the push goes', async () => {
    put(work, { 'src/new-a.ts': 'a\n' });
    let tried = 0;
    const failing: TaskPushGit = (args, ...rest) => {
      if (!args.includes('diff-tree')) return gitHere(args, ...rest);
      tried += 1;
      return Promise.resolve({ code: 128, stdout: '', stderr: 'broken' });
    };
    expect(await push(null, { git: failing, tell: true })).toMatchObject({ ok: true });
    // The relay takes one job at a time: this push ends after the comparison.
    expect(await push(null)).toMatchObject({ ok: true });
    expect(tried).toBeGreaterThan(0);
    expect(found).toEqual([]);
  });

  it('a commit that puts the file back is enough', async () => {
    put(work, { 'lib/c.ts': 'C\n', 'src/a.ts': 'A\n' });
    expect(await push(['src'])).toMatchObject(refusedFor('lib/c.ts'));
    git(work, 'checkout', '-q', base, '--', 'lib/c.ts');
    git(work, 'commit', '-qm', 'put back');
    expect(await push(['src'])).toMatchObject({ ok: true });
  });

  it('what came in from the default branch does not count: merged, or picked; what the merge lost does', async () => {
    const onMainSha = onMain({ 'lib/c.ts': 'main\n', 'docs/m.md': 'm\n' });
    put(work, { 'src/a.ts': 'A\n' });
    mergeMain();
    expect(await push(['src'])).toMatchObject({ ok: true });
    // Main's change to lib undone on the branch.
    git(work, 'checkout', '-q', base, '--', 'lib/c.ts');
    git(work, 'commit', '-qm', 'lost');
    expect(await push(['src'])).toMatchObject(refusedFor('lib/c.ts'));
    git(work, 'reset', '-q', '--hard', base);
    git(work, 'cherry-pick', onMainSha);
    put(work, { 'src/b.ts': 'B\n' });
    git(origin, 'update-ref', '-d', 'refs/heads/wtask/one');
    expect(await push(['src'])).toMatchObject({ ok: true });
  });

  it('a branch merged into main and going on (two merge bases) is held to its own new work', async () => {
    put(work, { 'src/a.ts': 'A\n' });
    expect(await push(['src'])).toMatchObject({ ok: true });
    // Main takes the branch while the branch takes main's other work.
    onMain({ 'docs/m.md': 'm\n' });
    const other = path.join(root, 'other');
    git(work, 'fetch', '-q', 'origin', 'main');
    git(other, 'fetch', '-q', 'origin', 'wtask/one');
    git(other, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    git(work, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
    put(work, { 'src/b.ts': 'B\n' });
    git(work, 'fetch', '-q', 'origin', 'main');
    expect(git(work, 'merge-base', '--all', 'HEAD', git(origin, 'rev-parse', 'main')).split('\n')).toHaveLength(2);
    expect(await push(['src'])).toMatchObject({ ok: true });
    put(work, { 'lib/c.ts': 'C\n' });
    expect(await push(['src'])).toMatchObject(refusedFor('lib/c.ts'));
    // Main's work undone counts too, although one merge base has it that way.
    git(work, 'rm', '-q', 'docs/m.md');
    git(work, 'checkout', '-q', base, '--', 'lib/c.ts');
    git(work, 'commit', '-qm', 'undo');
    const r = await push(['src']);
    expect(r).toMatchObject(refusedFor('docs/m.md'));
    expect((r as { error: string }).error).toContain(git(origin, 'rev-parse', 'main').slice(0, 12));
  });

  it('a folder main renamed does not move the branch\'s own new files', async () => {
    put(work, { 'src/n.ts': 'n\n' });
    const other = path.join(root, 'other');
    git(root, 'clone', '-q', origin, other);
    git(other, 'mv', 'src', 'app');
    git(other, 'commit', '-qm', 'rename');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    expect(await push(['src'])).toMatchObject({ ok: true });
  });

  it('a branch that conflicts with main is held to its own changes alone', async () => {
    onMain({ 'src/a.ts': 'main\n', 'lib/c.ts': 'main\n' });
    put(work, { 'src/a.ts': 'A\n' });
    expect(await push(['src'])).toMatchObject({ ok: true });
    put(work, { 'lib/c.ts': 'C\n' });
    expect(await push(['src'])).toMatchObject(refusedFor('lib/c.ts'));
  });

  it('an outside file both sides changed counts where the merge keeps main\'s side: deleted here, a binary, a submodule', async () => {
    const other = path.join(root, 'other');
    const gitlink = (dir: string, oid: string) => {
      git(dir, 'update-index', '--add', '--cacheinfo', `160000,${oid},vendor/x`);
      git(dir, 'commit', '-qm', 'pointer');
      return git(dir, 'rev-parse', 'HEAD');
    };
    // Both sides start with the binary and the submodule.
    onMain({ 'lib/i.bin': 'a\0a' });
    const first = gitlink(other, base);
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    mergeMain();
    expect(await push(['src'])).toMatchObject({ ok: true });
    const start = git(work, 'rev-parse', 'HEAD');
    fs.mkdirSync(path.join(other, 'vendor', 'x'), { recursive: true });
    put(other, { 'lib/c.ts': 'main\n', 'lib/i.bin': 'b\0b' });
    gitlink(other, first);
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    const commitOn = (change: () => void) => {
      git(work, 'reset', '-q', '--hard', start);
      change();
      git(work, 'commit', '-qm', 'conflict');
    };
    commitOn(() => { git(work, 'rm', '-q', 'lib/c.ts'); });
    expect(await push(['src'])).toMatchObject(refusedFor('lib/c.ts'));
    commitOn(() => { fs.writeFileSync(path.join(work, 'lib', 'i.bin'), 'c\0c'); git(work, 'add', 'lib/i.bin'); });
    expect(await push(['src'])).toMatchObject(refusedFor('lib/i.bin'));
    commitOn(() => { git(work, 'update-index', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/x`); });
    expect(await push(['src'])).toMatchObject(refusedFor('vendor/x'));
  });

  it('the remote\'s default branch is asked, not the repository\'s own ref, moved or old', async () => {
    put(work, { 'lib/c.ts': 'C\n' });
    git(work, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(await push(['src'])).toMatchObject(refusedFor('lib/c.ts'));
    git(work, 'reset', '-q', '--hard', base);
    onMain({ 'lib/c.ts': 'main\n' });
    mergeMain();
    git(work, 'update-ref', 'refs/remotes/origin/main', base);
    put(work, { 'src/a.ts': 'A\n' });
    expect(await push(['src'])).toMatchObject({ ok: true });
  });

  it('a task that started on another branch is not held to what that branch had', async () => {
    git(repo, 'checkout', '-q', '-b', 'develop');
    const develop = put(repo, { 'lib/d.ts': 'd\n' });
    git(work, 'reset', '-q', '--hard', develop);
    put(work, { 'src/a.ts': 'A\n' });
    expect(await push(['src'], { baseOid: develop })).toMatchObject({ ok: true });
    expect(await push(['src'])).toMatchObject(refusedFor('lib/d.ts'));
    // Its own change there is put back from where it started, not from main.
    put(work, { 'lib/d.ts': 'D\n' });
    const r = await push(['src'], { baseOid: develop });
    expect(r).toMatchObject(refusedFor('lib/d.ts'));
    expect((r as { error: string }).error).toContain(`${develop.slice(0, 12)}, where this task started`);
    // What main brought in since is not the start branch's: undoing it counts.
    git(work, 'reset', '-q', '--hard', 'HEAD~1');
    onMain({ 'docs/m.md': 'm\n' });
    mergeMain();
    expect(await push(['src'], { baseOid: develop })).toMatchObject({ ok: true });
    git(work, 'rm', '-q', 'docs/m.md');
    git(work, 'commit', '-qm', 'undo');
    expect(await push(['src'], { baseOid: develop })).toMatchObject(refusedFor('docs/m.md'));
  });

  it('a start commit that cannot be read refuses, rather than passing for one on the default branch', async () => {
    put(work, { 'src/a.ts': 'A\n' });
    expect(await push(['src'], { baseOid: 'd'.repeat(40) })).toMatchObject({ ok: false, reason: 'files-unchecked', error: expect.stringContaining('the commit the task started at') });
  });

  it('a rename needs both names, a deletion and a new file count, whatever diff.renames says', async () => {
    git(repo, 'config', 'diff.renames', 'copies');
    git(work, 'mv', 'lib/c.ts', 'src/c.ts');
    git(work, 'commit', '-qm', 'move');
    expect(await push(['src'])).toMatchObject(refusedFor('lib/c.ts'));
    expect(await push(['lib'])).toMatchObject(refusedFor('src/c.ts'));
    expect(await push(['lib', 'src'])).toMatchObject({ ok: true });
    put(work, { 'package.json': null, 'top.txt': 't\n' });
    expect(await push(['lib', 'src'])).toMatchObject(refusedFor('package.json', 'top.txt'));
  });

  it('a submodule is its own path', async () => {
    git(work, 'update-index', '--add', '--cacheinfo', `160000,${base},vendor/x`);
    git(work, 'commit', '-qm', 'pointer');
    expect(await push(['src', 'vendor/x/file.c'])).toMatchObject(refusedFor('vendor/x'));
    expect(await push(['vendor'])).toMatchObject({ ok: true });
  });

  it('a new changelog fragment and the lockfile of an agreed manifest go along; a changed or deleted fragment does not', async () => {
    put(work, { 'package.json': '{"a":1}\n', 'package-lock.json': '{}\n', 'changelog.d/2.md': 'two\n' });
    expect(await push(['package.json'])).toMatchObject({ ok: true });
    // Still a new one after its first push.
    put(work, { 'changelog.d/2.md': 'two, better\n' });
    expect(await push(['package.json'])).toMatchObject({ ok: true });
    put(work, { 'changelog.d/1.md': 'other\n' });
    expect(await push(['package.json'])).toMatchObject(refusedFor('changelog.d/1.md'));
    put(work, { 'changelog.d/1.md': null });
    expect(await push(['package.json'])).toMatchObject(refusedFor('changelog.d/1.md'));
    // A fragment folder the default branch does not have is any folder.
    put(work, { 'changelog.d/1.md': 'one\n', 'newsfragments/3.md': 'x\n' });
    expect(await push(['package.json'])).toMatchObject(refusedFor('newsfragments/3.md'));
  });

  it('case counts as the file system main\'s own folder is on takes it, not as the worker\'s repository says', async () => {
    const probe = path.join(root, 'probe');
    execFileSync('git', ['init', '-q', '--bare', probe]);
    const ignores = fs.existsSync(path.join(probe, 'CONFIG'));
    git(work, 'config', 'core.ignorecase', String(!ignores));
    put(work, { 'src/a.ts': 'A\n' });
    expect(await push(['SRC/A.ts'])).toMatchObject(ignores ? { ok: true } : refusedFor('src/a.ts'));
  });

  it('names a bounded number of paths, unreadable ones as text', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 14; i++) files[`out/f${String(i).padStart(2, '0')}`] = 'x\n';
    put(work, files);
    const r = (await push(['src'])) as { error: string; outsideFiles: string[] };
    expect(r.outsideFiles).toHaveLength(10);
    expect(r.error).toContain('out/f09 and 4 more');
  });

  it('a comparison that fails refuses under its own reason, says to try again, and the next push goes', async () => {
    put(work, { 'src/a.ts': 'A\n' });
    const compare = which === oldGit ? ['merge-base', 'no commit in common'] : ['merge-tree', 'could not be compared with the default branch'];
    for (const [verb, why] of [['fetch', 'could not be fetched'], ['diff-tree', 'could not be listed'], compare]) {
      const failing: TaskPushGit = (args, ...rest) => (args.includes(verb) ? Promise.resolve({ code: 128, stdout: '', stderr: 'boom' }) : gitHere(args, ...rest));
      const r = await push(['src'], { git: failing });
      expect(r, verb).toMatchObject({ ok: false, reason: 'files-unchecked', error: expect.stringContaining(why) });
      expect((r as { error: string }).error).toMatch(/Run task_push again.*Create PR/);
      expect(pushed()).toBe('');
    }
    expect(await push(['src'])).toMatchObject({ ok: true });
  });

  it('a branch with no commit in common with the default branch is not compared, so not pushed', async () => {
    git(work, 'checkout', '-q', '--orphan', 'lone');
    git(work, 'commit', '-qm', 'lone');
    git(work, 'branch', '-qM', 'lone', 'wtask/one');
    expect(await push(['src'], { baseOid: '0'.repeat(40) })).toMatchObject({ ok: false, reason: 'files-unchecked', error: expect.stringMatching(/unrelated histories|no commit in common/) });
  });
});

it('the fetch gets its own limit, less than the push has, and a slow one is told to run task_fetch', async () => {
  put(work, { 'src/a.ts': 'A\n' });
  const limits: (number | undefined)[] = [];
  const slow: TaskPushGit = (args, cwd, env, opts) => {
    if (!args.includes('fetch')) return defaultGit(args, cwd, env, opts);
    limits.push(opts?.timeoutMs);
    return Promise.resolve({ code: 1, stdout: '', stderr: '' });
  };
  expect(await push(['src'], { git: slow })).toMatchObject({ ok: false, reason: 'files-unchecked', error: expect.stringContaining('within 45 s; task_fetch') });
  expect(limits).toEqual([AGREED_FILES_FETCH_MS]);
  expect(AGREED_FILES_FETCH_MS).toBeLessThan(TASK_PUSH_TIMEOUT_MS);
});

it('an old git refuses a little more, never less: a file taken from main that main changed again elsewhere', async () => {
  const text = (top: string, end: string): string => [top, ...'abcdefgh', end, ''].join('\n');
  onMain({ 'lib/long.ts': text('0', '0') });
  mergeMain();
  put(work, { 'src/a.ts': 'A\n' });
  const taken = onMain({ 'lib/long.ts': text('1', '0') });
  git(work, 'fetch', '-q', 'origin', 'main');
  git(work, 'cherry-pick', taken);
  onMain({ 'lib/long.ts': text('1', '1') });
  expect(await push(['src'], { git: oldGit })).toMatchObject(refusedFor('lib/long.ts'));
  expect(await push(['src'], { git: defaultGit })).toMatchObject({ ok: true });
});
