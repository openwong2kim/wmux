// How a new worktree's files are written. git writes them one after the other
// unless checkout.workers says otherwise. On Windows, where opening and closing
// a small file is slow, four writers took a quarter to a third less time than
// one (bench/worktree-add.mjs). git itself keeps to one for fewer than 100 files
// and for files that go through a content filter, and before 2.32 it does not
// know the setting.
import { availableParallelism } from 'node:os';
import { git, type GitResult } from './git';

/** On four processors eight were hardly faster than four. */
export const CHECKOUT_WORKERS = Math.min(4, availableParallelism());

/**
 * How long `git worktree add` may take. The 30 seconds other commands get
 * ended the checkout of a large repository halfway on a slow disk, and could
 * leave its branch and part of its folder behind.
 */
export const WORKTREE_ADD_TIMEOUT_MS = 10 * 60_000;

/**
 * The `-c` arguments for a `git worktree add` in one repository. `read` runs
 * git there and resolves to its output, or null when it fails. A number of
 * workers the person or the repository has set stays as it is.
 */
export async function checkoutWorkerArgs(read: (args: string[]) => Promise<string | null>, workers = CHECKOUT_WORKERS): Promise<string[]> {
  if (workers < 2) return [];
  const own = await read(['config', '--get', 'checkout.workers']).catch(() => null);
  return own?.trim() ? [] : ['-c', `checkout.workers=${workers}`];
}

/** `git worktree add` with these arguments, in the repository `cwd` belongs to. */
export async function addWorktree(args: string[], cwd: string): Promise<GitResult> {
  const workers = await checkoutWorkerArgs(async (a) => (await git(a, cwd)).stdout);
  return git([...workers, 'worktree', 'add', ...args], cwd, undefined, WORKTREE_ADD_TIMEOUT_MS);
}
