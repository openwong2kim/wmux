// #3021 PR2b — a nested task's adopt merges its whole work onto the branch of
// the task that started it, in that task's worktree, and never into the main
// checkout. Real git, temp repositories.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { TaskAdoptService, type AdoptGit } from '../TaskAdoptService';
import { deliberateSleep } from '../../../test-utils/waitFor';

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-adopt-nested-')));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
  }).trim();

const write = (dir: string, rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};

/** main ← parent task worktree (one unpublished commit P) ← child task worktree
 *  branched from the parent's HEAD. */
function rig() {
  const repo = path.join(root, 'repo');
  const parent = path.join(root, 'parent');
  const child = path.join(root, 'child');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  // Content is compared byte for byte, so no line-ending conversion.
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@example.invalid');
  write(repo, 'src/a.ts', 'a\n');
  write(repo, 'lib/l.ts', 'l\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'worktree', 'add', '-q', '-b', 'wtask/parent', parent);
  write(parent, 'src/p.ts', 'parent work\n');
  git(parent, 'add', '.');
  git(parent, 'commit', '-qm', 'P');
  const parentHead = git(parent, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-q', '-b', 'wtask/child', child, parentHead);
  return { repo, parent, child, parentHead, mainHead: git(repo, 'rev-parse', 'HEAD') };
}

const svc = () => new TaskAdoptService();

/** Plain git for the tracing wrapper: argv only, a non-zero exit is data. */
const realGit: AdoptGit = (args, cwd, env) =>
  new Promise((resolve) => {
    execFile('git', args, { cwd, env: { ...process.env, ...(env ?? {}) }, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ stdout: String(stdout), stderr: String(stderr), code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0 });
    });
  });

describe('TaskAdoptService.adoptNested (#3021)', () => {
  it('merges the child\'s committed, uncommitted and new files onto the parent\'s branch; main, the child\'s branch and its index are untouched', async () => {
    const { repo, parent, child, parentHead, mainHead } = rig();
    write(child, 'src/c.ts', 'committed\n');
    git(child, 'add', '.');
    git(child, 'commit', '-qm', 'C');
    const childHead = git(child, 'rev-parse', 'HEAD');
    write(child, 'src/a.ts', 'edited, not committed\n');
    write(child, 'src/new.ts', 'untracked\n');
    const childStatus = git(child, 'status', '--porcelain');

    const res = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead, title: 'child work' });

    expect(res).toMatchObject({ ok: true, targetRepo: parent, base: parentHead });
    if (!res.ok) return;
    // Only the child's own paths: the parent's unpublished P is not counted.
    expect([...res.files].sort()).toEqual(['src/a.ts', 'src/c.ts', 'src/new.ts']);
    expect(fs.readFileSync(path.join(parent, 'src/a.ts'), 'utf8')).toBe('edited, not committed\n');
    expect(fs.readFileSync(path.join(parent, 'src/new.ts'), 'utf8')).toBe('untracked\n');
    expect(git(parent, 'log', '-1', '--format=%s')).toBe('adopt: child work (wtask-c)');
    expect(git(parent, 'rev-parse', 'HEAD^1')).toBe(parentHead);
    expect(git(parent, 'status', '--porcelain')).toBe('');
    // The main checkout and the child are exactly as they were.
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(mainHead);
    expect(fs.existsSync(path.join(repo, 'src/c.ts'))).toBe(false);
    expect(git(child, 'rev-parse', 'HEAD')).toBe(childHead);
    expect(git(child, 'status', '--porcelain')).toBe(childStatus);
    // One checked commit is merged, not the child's own commits.
    expect(() => git(parent, 'merge-base', '--is-ancestor', childHead, 'HEAD')).toThrow();
  });

  it('without a recorded base it measures from the merge base, still leaving the parent\'s own commits out', async () => {
    const { parent, child } = rig();
    write(child, 'src/c.ts', 'c\n');
    const res = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent' });
    expect(res).toMatchObject({ ok: true, files: ['src/c.ts'] });
  });

  it('a recorded base that is not an ancestor of the child\'s work falls back to the merge base', async () => {
    const { parent, child, mainHead } = rig();
    write(child, 'src/c.ts', 'c\n');
    const res = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: 'f'.repeat(40) });
    expect(res).toMatchObject({ ok: true, files: ['src/c.ts'] });
    if (res.ok) expect(res.base).not.toBe(mainHead);
  });

  it('refuses a dirty parent worktree and changes nothing', async () => {
    const { parent, child, parentHead } = rig();
    write(child, 'src/c.ts', 'c\n');
    write(parent, 'src/p.ts', 'parent edits in progress\n');
    const res = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead });
    expect(res).toMatchObject({ ok: false, reason: 'dirty-target' });
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(parentHead);
  });

  it('refuses a change outside the child\'s stored scope, comparing case exactly', async () => {
    const { parent, child, parentHead } = rig();
    write(child, 'lib/l.ts', 'outside\n');
    const out = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead, scope: ['src'] });
    expect(out).toMatchObject({ ok: false, reason: 'scope' });
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(parentHead);
    // Same path, other case: outside a case-exact scope.
    const upper = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead, scope: ['SRC'] });
    expect(upper).toMatchObject({ ok: false, reason: 'scope' });
    // Inside the scope it merges.
    git(child, 'checkout', '--', 'lib/l.ts');
    write(child, 'src/in.ts', 'inside\n');
    expect(await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead, scope: ['src'] })).toMatchObject({ ok: true, files: ['src/in.ts'] });
  });

  it('a conflict merges nothing and leaves the parent clean', async () => {
    const { parent, child, parentHead } = rig();
    write(child, 'src/p.ts', 'child version\n');
    write(parent, 'src/p.ts', 'parent moved on\n');
    git(parent, 'commit', '-qam', 'P2');
    const before = git(parent, 'rev-parse', 'HEAD');
    const res = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead });
    expect(res).toMatchObject({ ok: false, reason: 'conflict', files: ['src/p.ts'] });
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(parent, 'status', '--porcelain')).toBe('');
  });

  it('nothing changed since the child started is refused as empty', async () => {
    const { parent, child, parentHead } = rig();
    expect(await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead })).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('a child in another repository is refused', async () => {
    const { parent } = rig();
    const other = path.join(root, 'other');
    execFileSync('git', ['init', '-q', '-b', 'main', other]);
    write(other, 'x', 'x\n');
    git(other, 'add', '.');
    git(other, 'commit', '-qm', 'x');
    expect(await svc().adoptNested({ taskId: 'wtask-c', worktreePath: other, parentWorktreePath: parent, parentBranch: 'wtask/parent' })).toMatchObject({ ok: false, reason: 'not-a-task-worktree' });
  });

  it('a child-to-parent adopt and the parent\'s own adopt into main, started together, never overlap', async () => {
    const { parent, child, parentHead } = rig();
    write(child, 'src/c.ts', 'c\n');
    // Record which adopt each git call belongs to, holding the nested merge
    // open for a moment: with the lock the other adopt makes no call inside it.
    const log: string[] = [];
    let inMerge = false;
    const tracing: AdoptGit = async (args, cwd, env) => {
      if (args[0] === 'merge' && args[1] === '--no-ff') {
        inMerge = true;
        await deliberateSleep(150, 'latency inside the merge stub, so an unlocked adopt would run its git calls during it');
        const r = await realGit(args, cwd, env);
        inMerge = false;
        return r;
      }
      if (inMerge) log.push(`${cwd}: ${args[0]}`);
      return realGit(args, cwd, env);
    };
    const s = new TaskAdoptService({ git: tracing });
    const [nested, rootAdopt] = await Promise.all([
      s.adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead }),
      s.adopt({ taskId: 'wtask-p', worktreePath: parent, commit: true }),
    ]);
    expect(nested.ok).toBe(true);
    expect(rootAdopt.ok).toBe(true);
    expect(log).toEqual([]);
  });

  it('refuses a parent worktree that is not on its task branch', async () => {
    const { parent, child, parentHead } = rig();
    write(child, 'src/c.ts', 'c\n');
    git(parent, 'checkout', '-q', '--detach');
    expect(await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead })).toMatchObject({ ok: false, reason: 'not-a-task-worktree' });
    git(parent, 'checkout', '-q', '-b', 'side');
    expect(await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead })).toMatchObject({ ok: false, reason: 'not-a-task-worktree' });
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(parentHead);
  });

  it('a child that took in its parent\'s later commits is measured from what they share, not from where it started', async () => {
    const { parent, child, parentHead } = rig();
    write(parent, 'lib/l.ts', 'parent change outside the child scope\n');
    git(parent, 'commit', '-qam', 'P2');
    git(child, 'merge', '-q', '--no-edit', 'wtask/parent');
    write(child, 'src/c.ts', 'c\n');
    const res = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead, scope: ['src'] });
    expect(res).toMatchObject({ ok: true, files: ['src/c.ts'] });
  });

  it('a path holding pattern characters is a plain path to the scope check', async () => {
    const { parent, child, parentHead } = rig();
    write(child, 'src/[id]/page.tsx', 'p\n');
    expect(await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead, scope: ['src'] })).toMatchObject({ ok: true, files: ['src/[id]/page.tsx'] });
  });

  it('refuses a child that adds a secret file, and merges nothing', async () => {
    const { parent, child, parentHead } = rig();
    write(child, '.env', 'API_KEY=sk-live-0123456789abcdef0123456789abcdef\n');
    const res = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead });
    expect(res).toMatchObject({ ok: false, reason: 'secret' });
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(parentHead);
  });

  it('adopting again with no new work is refused as empty, with no second merge', async () => {
    const { parent, child, parentHead } = rig();
    write(child, 'src/c.ts', 'c\n');
    expect((await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead })).ok).toBe(true);
    const after = git(parent, 'rev-parse', 'HEAD');
    expect(await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead })).toMatchObject({ ok: false, reason: 'empty' });
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(after);
  });

  it('a branch rewritten after the child started is refused, so its old commits are not taken in as the child\'s', async () => {
    const { parent, child, parentHead } = rig();
    write(child, 'src/new.ts', 'n\n');
    git(parent, 'reset', '-q', '--hard', 'HEAD~1');
    const res = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead, scope: ['src'] });
    expect(res).toMatchObject({ ok: false, reason: 'needs_rebase' });
    expect(fs.existsSync(path.join(parent, 'src/new.ts'))).toBe(false);
  });

  it('a second adopt of new edits to the same file builds on the first', async () => {
    const { parent, child, parentHead } = rig();
    write(child, 'src/a.ts', 'one\n');
    expect((await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead })).ok).toBe(true);
    write(child, 'src/a.ts', 'two\n');
    const second = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead });
    expect(second).toMatchObject({ ok: true, files: ['src/a.ts'] });
    expect(fs.readFileSync(path.join(parent, 'src/a.ts'), 'utf8')).toBe('two\n');
  });

  it('a secret the child committed and later removed never reaches the parent\'s history', async () => {
    const { parent, child, parentHead } = rig();
    write(child, '.env', 'API_KEY=sk-live-0123456789abcdef0123456789abcdef\n');
    git(child, 'add', '.');
    git(child, 'commit', '-qm', 'oops');
    git(child, 'rm', '-q', '.env');
    git(child, 'commit', '-qm', 'remove it');
    write(child, 'src/ok.ts', 'fine\n');
    expect(await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead })).toMatchObject({ ok: true, files: ['src/ok.ts'] });
    expect(git(parent, 'log', '--full-history', '--format=%H', 'HEAD', '--', '.env')).toBe('');
  });

  it('stops before merging when a pane started a turn meanwhile', async () => {
    const { parent, child, parentHead } = rig();
    write(child, 'src/c.ts', 'c\n');
    const res = await svc().adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead, beforeMerge: async () => 'another agent is mid-turn' });
    expect(res).toMatchObject({ ok: false, reason: 'busy', error: 'another agent is mid-turn' });
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(parentHead);
  });

  it('says so when undoing a failed merge fails too, instead of claiming nothing changed', async () => {
    const { parent, child, parentHead } = rig();
    write(child, 'src/c.ts', 'c\n');
    const failing: AdoptGit = async (args, cwd, env) => {
      if (args[0] === 'merge' && args[1] === '--no-ff') return { stdout: '', stderr: 'hook refused', code: 1 };
      if (args[0] === 'merge' && args[1] === '--abort') return { stdout: '', stderr: 'abort failed', code: 128 };
      return realGit(args, cwd, env);
    };
    const res = await new TaskAdoptService({ git: failing }).adoptNested({ taskId: 'wtask-c', worktreePath: child, parentWorktreePath: parent, parentBranch: 'wtask/parent', baseOid: parentHead });
    expect(res).toMatchObject({ ok: false, reason: 'error' });
    if (!res.ok) expect(res.error).toMatch(/may be mid-merge/);
  });
});
