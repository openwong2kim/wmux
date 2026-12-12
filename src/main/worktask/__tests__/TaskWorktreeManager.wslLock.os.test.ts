// A task worktree of a repository inside WSL is locked right after it is
// made: its folder is on a Windows drive, so a `git worktree prune` run in the
// distro would otherwise drop it. Removal takes off only wmux's own lock.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { TaskWorktreeManager, WMUX_TASK_LOCK_REASON, type TaskWorktreePlan } from '../TaskWorktreeManager';

const SHA = 'd'.repeat(40);

function fakeGit(handler: (args: string[]) => string | Error = () => '') {
  const calls: Array<{ args: string[]; cwd: string }> = [];
  const runGit = async (args: string[], cwd: string) => {
    calls.push({ args, cwd });
    const out = handler(args);
    if (out instanceof Error) throw out;
    return { stdout: out, stderr: '' };
  };
  return { calls, mgr: new TaskWorktreeManager({ runGit: runGit as never }) };
}

const plan = (repoRoot: string): TaskWorktreePlan => ({
  repoRoot, repoHash: 'h', taskSlug: 's', worktreePath: '/tmp/wt-s', branch: 'wtask/s', metaDir: '/tmp/meta-s',
});
const noBranch = (args: string[]): string | Error => (args[0] === 'rev-parse' && args.includes('--quiet') ? new Error('absent') : '');
const locks = (calls: Array<{ args: string[] }>) => calls.filter((c) => c.args[0] === 'worktree' && c.args[1] === 'lock').map((c) => c.args);

describe('locking a task worktree of a repository inside WSL', () => {
  it('locks the new worktree with wmux\'s reason, for both share spellings and both kinds of worktree', async () => {
    for (const root of ['//wsl.localhost/Ubuntu/home/me/r', '\\\\wsl$\\Ubuntu\\home\\me\\r']) {
      // The worktree path as the manager resolved it (D:\\tmp\\wt-s on a Windows runner).
      const a = fakeGit(noBranch);
      const made = await a.mgr.createWorktree(plan(root));
      expect(made).toMatchObject({ ok: true });
      const madePath = (made as { worktreePath: string }).worktreePath;
      expect(locks(a.calls)).toEqual([['worktree', 'lock', '--reason', WMUX_TASK_LOCK_REASON, madePath]]);
      const b = fakeGit();
      expect(await b.mgr.createDetachedWorktree(plan(root), SHA)).toMatchObject({ ok: true });
      expect(locks(b.calls)).toEqual([['worktree', 'lock', '--reason', WMUX_TASK_LOCK_REASON, madePath]]);
    }
  });

  it('leaves a worktree of any other repository unlocked', async () => {
    const a = fakeGit(noBranch);
    expect(await a.mgr.createWorktree(plan('/home/me/r'))).toMatchObject({ ok: true });
    const b = fakeGit();
    expect(await b.mgr.createDetachedWorktree(plan('D:\\r'), SHA)).toMatchObject({ ok: true });
    expect([...locks(a.calls), ...locks(b.calls)]).toEqual([]);
  });

  it('a lock that fails does not fail the worktree', async () => {
    const { mgr, calls } = fakeGit((args) => (args[1] === 'lock' ? new Error('unknown subcommand') : noBranch(args)));
    expect(await mgr.createWorktree(plan('//wsl.localhost/Ubuntu/home/me/r'))).toMatchObject({ ok: true, branch: 'wtask/s' });
    expect(locks(calls)).toHaveLength(1);
  });
});

describe('removing a locked task worktree', () => {
  let tmp: string;
  let repo: string;
  const git = (args: string[], cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  beforeEach(() => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-wsl-lock-')));
    repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    git(['init', '-q', '-b', 'main']);
    git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const worktree = (name: string, reason: string) => {
    const wt = path.join(tmp, name);
    git(['worktree', 'add', '-q', '-b', `wtask/${name}`, wt]);
    git(['worktree', 'lock', '--reason', reason, wt]);
    return wt;
  };

  it('takes off wmux\'s own lock and removes the worktree; a lock with another reason stays and keeps it', async () => {
    const mgr = new TaskWorktreeManager({ worktreesRoot: tmp });
    const ours = worktree('ours', WMUX_TASK_LOCK_REASON);
    expect(await mgr.removeWorktree(repo, 'h', ours)).toEqual({ ok: true });
    expect(fs.existsSync(ours)).toBe(false);

    const theirs = worktree('theirs', 'on a USB drive');
    expect(await mgr.removeWorktree(repo, 'h', theirs)).toMatchObject({ ok: false, preserved: true });
    expect(fs.existsSync(theirs)).toBe(true);
    expect(git(['worktree', 'list', '--porcelain'])).toContain('locked on a USB drive');
  });
});
