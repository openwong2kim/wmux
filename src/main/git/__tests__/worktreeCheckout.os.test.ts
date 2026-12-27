import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addWorktree, checkoutWorkerArgs, WORKTREE_ADD_TIMEOUT_MS } from '../worktreeCheckout';
import { TaskWorktreeManager, type RunGitOptions } from '../../worktask/TaskWorktreeManager';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-checkout-')));
const repo = path.join(root, 'repo');
const FILES = 150;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

beforeAll(() => {
  fs.mkdirSync(repo);
  for (let i = 0; i < FILES; i++) fs.writeFileSync(path.join(repo, `f${i}.txt`), `${i}\n`);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'files');
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

describe('the writers of a new worktree', () => {
  it('are several, unless a number is set already or there is one processor', async () => {
    expect(await checkoutWorkerArgs(async () => null, 4)).toEqual(['-c', 'checkout.workers=4']);
    expect(await checkoutWorkerArgs(async () => { throw new Error('not set'); }, 4)).toEqual(['-c', 'checkout.workers=4']);
    expect(await checkoutWorkerArgs(async () => '1\n', 4)).toEqual([]);
    expect(await checkoutWorkerArgs(async () => null, 1)).toEqual([]);
  });

  it('write every file, clean, on a branch of its own', async () => {
    const worktree = path.join(root, 'side');
    expect(await addWorktree(['-b', 'side', worktree], repo)).toMatchObject({ code: 0 });
    expect(fs.readdirSync(worktree).filter((f) => f !== '.git')).toHaveLength(FILES);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(git(worktree, 'branch', '--show-current').trim()).toBe('side');
  });
});

it('a task\'s worktree gets them too, and longer than any other command', async () => {
  const calls: Array<{ args: string[]; opts?: RunGitOptions }> = [];
  const manager = new TaskWorktreeManager({
    runGit: async (args, _cwd, opts) => {
      calls.push({ args, opts });
      if (args[0] === 'config') return { stdout: '3\n', stderr: '' };
      if (args.includes('--verify')) throw new Error('absent');
      return { stdout: '', stderr: '' };
    },
  });
  const plan = { repoRoot: repo, repoHash: 'h', taskSlug: 's', metaDir: path.join(root, 'm'), worktreePath: path.join(root, 'task'), branch: 'wtask/s' };
  expect((await manager.createWorktree(plan)).ok).toBe(true);
  // The repository's own number of writers stands.
  expect(calls.find((c) => c.args[1] === 'add')?.opts).toEqual({ timeoutMs: WORKTREE_ADD_TIMEOUT_MS, config: [] });
});
