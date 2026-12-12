// The lock wmux puts on a task worktree of a repository inside WSL (see
// TaskWorktreeManager): its folder is on a Windows drive, which Linux git
// cannot see, so a `git worktree prune` run in the distro would drop a live
// worktree, and a locked one is never pruned. Anything that reads a lock as
// "a person is keeping this" asks heldByLock, so wmux's own lock never keeps
// a folder from wmux's own cleanup, while a lock with any other reason does.
import fs from 'node:fs';

export const WMUX_TASK_LOCK_REASON = 'wmux task worktree';

/** Whether a worktree's `locked` file text is wmux's own lock. */
export function isWmuxTaskLock(text: string): boolean {
  return text.trim() === WMUX_TASK_LOCK_REASON;
}

/** Whether the lock file at `lockFile` holds the worktree for someone else:
 *  present and not wmux's own lock. A lock that cannot be read holds it. */
export function heldByLock(lockFile: string): boolean {
  if (!fs.existsSync(lockFile)) return false;
  try {
    return !isWmuxTaskLock(fs.readFileSync(lockFile, 'utf8'));
  } catch {
    return true;
  }
}
