// A merge an earlier run of the app left on the disk: real git, and a stand-in
// npm that notes each start and the folder it ran in, and off Windows runs on
// while the file `hold` is there. Asking for the status
// (the Git page does when it opens) starts nothing; mergeVerify starts the checks.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => { captured.set(channel, fn); },
    removeHandler: (channel: string) => { captured.delete(channel); },
  },
}));

// Before the imports: the environment of a started program is kept from its first use on.
const { root, npmLog, hold } = vi.hoisted(() => {
  const [fs, os, path] = [process.getBuiltinModule('node:fs'), process.getBuiltinModule('node:os'), process.getBuiltinModule('node:path')];
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-found-merge-')));
  const bin = path.join(root, 'bin');
  const [npmLog, hold] = [path.join(root, 'npm.log'), path.join(root, 'hold')];
  fs.mkdirSync(bin);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'npm.cmd'), `@echo %*^|%CD%>>"${npmLog}"\r\n`);
  else fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\necho "$*|$PWD|$$" >> '${npmLog}'\nwhile [ -e '${hold}' ]; do sleep 0.05; done\n`, { mode: 0o755 });
  // A gh that tells the branch, and what the git it starts would be given.
  if (process.platform !== 'win32') fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$COMMAND_HOOK_LOCK" >> '${root}/gh.log'\necho main\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  return { root, npmLog, hold };
});

import { registerWorktreeHandlers, repoLockKeyFor, withRepoLock, type MergeActionResult, type MergeStatusResult } from '../worktree.handler';
import type { MergeSessionStatus } from '../../../git/mergeSession';
import { IPC } from '../../../../shared/constants';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (cwd: string, files: Record<string, string>, message: string) => {
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(cwd, name), text);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', message);
};
const npmLines = () => (fs.existsSync(npmLog) ? fs.readFileSync(npmLog, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => line.split('|')) : []);
/** What npm was started with, and where. */
const npmRuns = () => npmLines().map(([args, folder]) => [args, path.resolve(folder)]);
const isRunning = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };

let count = 0;
/** main and feat, each with a commit of its own: feat changes f.txt, adds g.txt and renames old.txt. */
function repository(ofMain: Record<string, string>): string {
  const repo = path.join(root, `case-${count++}`, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@localhost');
  git(repo, 'config', 'user.name', 't');
  commit(repo, { 'f.txt': 'a\n', 'old.txt': 'kept\n' }, 'base');
  git(repo, 'checkout', '-qb', 'feat');
  git(repo, 'mv', 'old.txt', 'new.txt');
  commit(repo, { 'f.txt': 'feat\n', 'g.txt': 'new\n' }, 'feat');
  git(repo, 'checkout', '-q', 'main');
  commit(repo, ofMain, 'main moves on');
  return repo;
}
/** The same, with the merge of feat left in the folder wmux makes for it. */
function leftBehind(ofMain: Record<string, string>): { repo: string; folder: string } {
  const repo = repository(ofMain);
  const folder = path.join(path.dirname(repo), 'repo-worktrees', '.wmux-merge-feat');
  git(repo, 'worktree', 'add', '-q', '--detach', folder, 'main');
  try { git(folder, 'merge', '--no-commit', '--no-ff', 'feat'); } catch { /* a merge with conflicts ends with 1 */ }
  return { repo, folder };
}

const call = async <T>(channel: string, repo: string) => (await captured.get(channel)!({}, repo)) as T;
const statusOf = async (repo: string, channel: string = IPC.WORKTREE_MERGE_STATUS): Promise<MergeSessionStatus> => {
  const res = await call<MergeStatusResult>(channel, repo);
  if (!res.ok || !res.status) throw new Error(`no merge: ${JSON.stringify(res)}`);
  return res.status;
};
const settled = (repo: string) => vi.waitFor(async () => {
  const status = await statusOf(repo);
  expect(status.phase).not.toBe('verifying');
  return status;
}, { timeout: 30_000, interval: 50 });

beforeEach(() => {
  captured.clear();
  registerWorktreeHandlers();
  for (const file of [npmLog, hold]) fs.rmSync(file, { force: true });
});
afterAll(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

describe('a merge found on the disk', () => {
  it('waits, and its checks run once when they are asked for', async () => {
    const { repo, folder } = leftBehind({ 'h.txt': 'main\n' });
    // Two lists on the page ask at the same time.
    const [one, two] = await Promise.all([statusOf(repo), statusOf(repo)]);
    expect(one).toMatchObject({ phase: 'clean', changedFiles: 3, conflicts: [] });
    expect(path.resolve(one.integrationPath)).toBe(folder);
    expect(two.sessionId).toBe(one.sessionId);
    expect(await call<MergeActionResult>(IPC.WORKTREE_MERGE_LAND, repo)).toMatchObject({ ok: false });
    expect(await statusOf(repo)).toEqual(one);
    expect(npmRuns()).toEqual([]);

    // Pressed twice. The checks run on until both have their answer.
    fs.writeFileSync(hold, '');
    const pressed = await Promise.all([statusOf(repo, IPC.WORKTREE_MERGE_VERIFY), statusOf(repo, IPC.WORKTREE_MERGE_VERIFY)]);
    fs.rmSync(hold);
    expect(pressed.map((s) => s.phase)).toEqual(['verifying', 'verifying']);
    expect(await settled(repo)).toMatchObject({ phase: 'verified', changedFiles: 3 });
    expect(npmRuns()).toEqual([['test', folder], ['run lint', folder]]);

    expect(await call<MergeActionResult>(IPC.WORKTREE_MERGE_LAND, repo)).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(repo, 'f.txt'), 'utf8').trim()).toBe('feat');
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('with conflicts waits as well once they are resolved', async () => {
    const { repo, folder } = leftBehind({ 'f.txt': 'main\n' });
    expect(await statusOf(repo)).toMatchObject({ phase: 'conflicted', conflicts: ['f.txt'] });
    // Not to be checked while it has conflicts.
    expect(await statusOf(repo, IPC.WORKTREE_MERGE_VERIFY)).toMatchObject({ phase: 'conflicted' });
    // Resolved by hand, with one more file.
    for (const name of ['f.txt', 'i.txt']) fs.writeFileSync(path.join(folder, name), 'both\n');
    git(folder, 'add', '-A');
    expect(await statusOf(repo)).toMatchObject({ phase: 'clean', changedFiles: 4, conflicts: [] });
    expect(npmRuns()).toEqual([]);

    await statusOf(repo, IPC.WORKTREE_MERGE_VERIFY);
    expect(await settled(repo)).toMatchObject({ phase: 'verified' });
    expect(npmRuns()).toEqual([['test', folder], ['run lint', folder]]);
  });

  it('is counted without fetching what a partial clone lacks', async () => {
    const { repo, folder } = leftBehind({ 'h.txt': 'main\n' });
    const asked = path.join(root, 'asked');
    git(folder, 'mv', '-f', 'f.txt', 'moved.txt');
    const lacking = git(folder, 'rev-parse', 'HEAD:f.txt');
    fs.rmSync(path.join(repo, '.git', 'objects', lacking.slice(0, 2), lacking.slice(2)));
    for (const [key, value] of [['core.repositoryformatversion', '1'], ['extensions.partialClone', 'origin'], ['remote.origin.promisor', 'true'],
      ['remote.origin.url', path.join(root, 'nowhere.git')], ['remote.origin.uploadpack', `echo asked >> '${asked}'; false`]]) git(repo, 'config', key, value);
    // Without the contents a renamed file is one that is gone and one that is new: f, moved, g, old, new.
    expect(await statusOf(repo)).toMatchObject({ phase: 'clean', changedFiles: 5 });
    expect(fs.existsSync(asked)).toBe(false);
    // By hand the same count asks the remote.
    expect(() => git(folder, 'diff', '--cached', '--name-only')).toThrow();
    expect(fs.existsSync(asked)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('asks gh where it goes as wmux asks by itself', async () => {
    const { repo } = leftBehind({ 'h.txt': 'main\n' });
    git(repo, 'remote', 'add', 'origin', 'https://github.com/t/t.git');
    expect(await statusOf(repo)).toMatchObject({ phase: 'clean' });
    expect(fs.readFileSync(path.join(root, 'gh.log'), 'utf8')).toBe('true\n');
  });

  it('is looked at again when its checks are asked for', async () => {
    const { repo, folder } = leftBehind({ 'h.txt': 'main\n' });
    git(repo, 'checkout', '-qb', 'clash', 'main~1');
    commit(repo, { 'h.txt': 'clash\n' }, 'clash');
    git(repo, 'checkout', '-q', 'main');
    expect(await statusOf(repo)).toMatchObject({ phase: 'clean' });
    // Another merge in its place, with conflicts.
    git(folder, 'merge', '--abort');
    expect(() => git(folder, 'merge', '--no-commit', '--no-ff', 'clash')).toThrow();
    expect(await statusOf(repo, IPC.WORKTREE_MERGE_VERIFY)).toMatchObject({ phase: 'conflicted', conflicts: ['h.txt'], sourceOid: git(repo, 'rev-parse', 'clash') });
    expect(npmRuns()).toEqual([]);
  });

  it('is gone when nothing is left of it by the time its checks are asked for', async () => {
    const { repo, folder } = leftBehind({ 'h.txt': 'main\n' });
    await statusOf(repo);
    git(folder, 'merge', '--abort');
    expect(await call<MergeStatusResult>(IPC.WORKTREE_MERGE_VERIFY, repo)).toEqual({ ok: true, status: null });
    expect(npmRuns()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('leaves no checks running when it is discarded right after the press', async () => {
    const { repo, folder } = leftBehind({ 'h.txt': 'main\n' });
    await statusOf(repo);
    fs.writeFileSync(hold, '');
    // Both wait for something else at work in the repository, as a push is.
    let end!: () => void;
    const other = withRepoLock((await repoLockKeyFor(repo))!, () => new Promise<void>((resolve) => { end = resolve; }));
    const pressed = call<MergeStatusResult>(IPC.WORKTREE_MERGE_VERIFY, repo);
    await statusOf(repo);
    const discarded = call<MergeActionResult>(IPC.WORKTREE_MERGE_DISCARD, repo);
    await statusOf(repo);
    end();
    await other;
    expect(await pressed).toMatchObject({ ok: true, status: { phase: 'verifying' } });
    expect(await discarded).toEqual({ ok: true });
    expect(fs.existsSync(folder)).toBe(false);
    await vi.waitFor(() => expect(npmLines().filter(([, , pid]) => isRunning(Number(pid)))).toEqual([]), { timeout: 5_000 });
  });

  it('can be discarded before its checks', async () => {
    const { repo, folder } = leftBehind({ 'h.txt': 'main\n' });
    const before = git(repo, 'rev-parse', 'main');
    await statusOf(repo);
    expect(await call<MergeActionResult>(IPC.WORKTREE_MERGE_DISCARD, repo)).toEqual({ ok: true });
    expect(fs.existsSync(folder)).toBe(false);
    expect(git(repo, 'rev-parse', 'main')).toBe(before);
    expect(await call<MergeStatusResult>(IPC.WORKTREE_MERGE_STATUS, repo)).toEqual({ ok: true, status: null });
    expect(await call<MergeStatusResult>(IPC.WORKTREE_MERGE_VERIFY, repo)).toEqual({ ok: true, status: null });
    expect(npmRuns()).toEqual([]);
  });
});

describe('a merge started in this run', () => {
  it('goes on to its checks by itself once its conflicts are resolved', async () => {
    const repo = repository({ 'f.txt': 'main\n' });
    const source = path.join(path.dirname(repo), 'feat');
    git(repo, 'worktree', 'add', '-q', source, 'feat');
    expect(await captured.get(IPC.WORKTREE_MERGE_START)!({}, repo, source)).toMatchObject({ ok: true, status: { phase: 'conflicted' } });
    const folder = (await statusOf(repo)).integrationPath;
    fs.writeFileSync(path.join(folder, 'f.txt'), 'both\n');
    git(folder, 'add', 'f.txt');
    // Two lists on the page ask at the same time. The checks run on until both have their answer.
    fs.writeFileSync(hold, '');
    const [one, two] = await Promise.all([statusOf(repo), statusOf(repo)]);
    fs.rmSync(hold);
    expect([one.phase, two.phase]).toEqual(['verifying', 'verifying']);
    expect(await settled(repo)).toMatchObject({ phase: 'verified', changedFiles: 3 });
    expect(npmRuns()).toEqual([['test', folder], ['run lint', folder]]);
  });
});
