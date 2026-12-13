// #3021 PR2 — a task's own fan-out branches its tasks from the commit the
// parent's worktree has checked out, in the parent's repository; a fan-out of
// a human-owned workspace still branches from origin's default branch.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { FanOutService, type FanOutDaemonPort, type FanOutRendererPort } from '../FanOutService';
import { TaskWorktreeManager, type TaskWorktreePlan } from '../TaskWorktreeManager';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import { setTaskLedgerForTests } from '../../deck/taskLedgerHost';
import { FanOutGuards, setFanOutGuardsForTests } from '../fanoutGuards';

let root: string;
let ledger: TaskLedger;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-fanout-nested-base-')));
  setFanOutGuardsForTests(new FanOutGuards({ dir: root, countLiveTasks: () => 0, ledgerTaskOwner: () => null }));
  ledger = new TaskLedger({ dir: path.join(root, 'ledger') });
  setTaskLedgerForTests(ledger);
});
afterEach(() => {
  setFanOutGuardsForTests(null);
  setTaskLedgerForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

function daemonFake(): FanOutDaemonPort {
  let seq = 0;
  return {
    rpc: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'task.mission.start') {
        seq++;
        return { ok: true, taskId: `wtask-n-${seq}0000000`, channelId: `ch-${seq}` };
      }
      if (method === 'task.mission.update') return { ok: true, taskId: params['taskId'] };
      return { ok: true };
    }),
  };
}

function rendererFake(): FanOutRendererPort {
  let ws = 0;
  return {
    spawnWorkspace: vi.fn(async () => {
      ws++;
      return { workspaceId: `ws-child-${ws}`, ptyId: `pty-${ws}` };
    }),
  };
}

const req = {
  idempotencyKey: 'nested-base-1',
  prompt: 'do it',
  titles: ['child work'],
  agentCmd: 'claude',
  verifiedWorkspaceId: 'ws-parent',
};

/** origin (bare) ← repo (main) + a parent task worktree one commit ahead of origin. */
function parentRig() {
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  const parentWt = path.join(root, 'parent-wt');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'worktree', 'add', '-q', '-b', 'wtask/parent', parentWt);
  fs.writeFileSync(path.join(parentWt, 'p.txt'), 'parent\n');
  git(parentWt, 'add', '.');
  git(parentWt, 'commit', '-qm', 'parent work');
  return { repo, parentWt, originMain: git(repo, 'rev-parse', 'refs/remotes/origin/main'), parentHead: git(parentWt, 'rev-parse', 'HEAD') };
}

function service() {
  const worktrees = new TaskWorktreeManager({ worktreesRoot: path.join(root, 'worktrees') });
  return new FanOutService({ daemon: daemonFake(), renderer: rendererFake(), worktrees, ledger, autonomy: async () => undefined });
}

describe('FanOutService — the base of a task started from inside a task (#3021)', () => {
  it('a nested task branches from the parent worktree\'s HEAD, in the parent\'s repository', async () => {
    const { repo, parentWt, parentHead, originMain } = parentRig();
    expect(parentHead).not.toBe(originMain);
    const res = await service().start({ ...req, repoPath: parentWt, baseAtCallerHead: true, caller: { kind: 'pane', paneId: 'p-parent' } });
    expect(res.tasks[0].ok).toBe(true);
    const childWt = res.tasks[0].worktreePath!;
    expect(git(childWt, 'rev-parse', 'HEAD')).toBe(parentHead);
    expect(res.tasks[0].branch).toMatch(/^wtask\//);
    expect(git(childWt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(res.tasks[0].branch);
    // The same repository: the child shares the parent's object store.
    const common = (dir: string) => fs.realpathSync(git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    expect(common(childWt)).toBe(common(repo));
    // The child's row records that commit as its base, so its changes are
    // measured from the parent's HEAD and the parent's own unpublished
    // commits never count as the child's.
    expect(ledger.get(res.tasks[0].taskId!)?.dispatch?.baseOid).toBe(parentHead);
  });

  it('a parent in a SHA-256 repository: the child branches from its 64-hex HEAD', async () => {
    const repo = path.join(root, 'repo256');
    execFileSync('git', ['init', '-q', '--object-format=sha256', '-b', 'main', repo]);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');
    const head = git(repo, 'rev-parse', 'HEAD');
    expect(head).toMatch(/^[0-9a-f]{64}$/);
    const worktrees = new TaskWorktreeManager({ worktreesRoot: path.join(root, 'worktrees') });
    expect(await worktrees.resolveHeadBase(repo)).toEqual({ oid: head });
  });

  it('depth 1 unchanged: without it the task branches from origin\'s default branch, not the checkout', async () => {
    const { parentWt, originMain } = parentRig();
    const res = await service().start({ ...req, idempotencyKey: 'nested-base-d1', repoPath: parentWt });
    expect(res.tasks[0].ok).toBe(true);
    expect(git(res.tasks[0].worktreePath!, 'rev-parse', 'HEAD')).toBe(originMain);
  });
});

describe('FanOutService — which base resolver runs', () => {
  function fakeWorktrees() {
    const plan = (slug: string): TaskWorktreePlan => ({
      repoRoot: '/repo', repoHash: 'h', taskSlug: slug,
      worktreePath: path.join(root, 'wt', slug), branch: `wtask/${slug}`, metaDir: path.join(root, 'meta', slug),
    });
    return {
      preflight: vi.fn(async (_r: string, _t: string, taskId: string) => ({ ok: true as const, plan: plan(taskId.slice(-8)) })),
      createWorktree: vi.fn(async (p: TaskWorktreePlan, _baseOid?: string) => ({ ok: true as const, worktreePath: p.worktreePath, branch: p.branch })),
      removeWorktree: vi.fn(async () => ({ ok: true as const })),
      resolveBase: vi.fn(async () => ({ oid: 'c'.repeat(40), ref: 'refs/remotes/origin/main' })),
      resolveHeadBase: vi.fn(async (): Promise<{ oid: string } | { error: string }> => ({ oid: 'e'.repeat(40) })),
    };
  }
  const svcWith = (worktrees: ReturnType<typeof fakeWorktrees>) =>
    new FanOutService({ daemon: daemonFake(), renderer: rendererFake(), worktrees: worktrees as unknown as TaskWorktreeManager, ledger, autonomy: async () => undefined });

  it('a nested start reads the HEAD of the repository the tasks are made in, never origin', async () => {
    const w = fakeWorktrees();
    const res = await svcWith(w).start({ ...req, repoPath: '/repo', baseAtCallerHead: true });
    expect(res.ok).toBe(true);
    expect(w.resolveHeadBase).toHaveBeenCalledWith('/repo');
    expect(w.resolveBase).not.toHaveBeenCalled();
    expect(w.createWorktree.mock.calls[0][1]).toBe('e'.repeat(40));
  });

  it('a nested start whose parent HEAD cannot be read starts nothing', async () => {
    const w = fakeWorktrees();
    w.resolveHeadBase.mockResolvedValue({ error: 'could not read the commit checked out in /repo' });
    const res = await svcWith(w).start({ ...req, repoPath: '/repo', baseAtCallerHead: true });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/could not read the commit checked out/);
    expect(w.createWorktree).not.toHaveBeenCalled();
  });

  it('depth 1 unchanged: a start without it resolves origin\'s default branch only', async () => {
    const w = fakeWorktrees();
    const res = await svcWith(w).start({ ...req, repoPath: '/repo' });
    expect(res.ok).toBe(true);
    expect(w.resolveBase).toHaveBeenCalledWith('/repo');
    expect(w.resolveHeadBase).not.toHaveBeenCalled();
    expect(w.createWorktree.mock.calls[0][1]).toBe('c'.repeat(40));
  });

  it('a nested dependent task reads the parent HEAD again when it launches', async () => {
    const w = fakeWorktrees();
    const svc = svcWith(w);
    const r = await svc.start({ ...req, titles: ['first', 'second'], repoPath: '/repo', baseAtCallerHead: true, dependsOn: [[], [0]] });
    expect(r.ok).toBe(true);
    w.resolveHeadBase.mockResolvedValue({ oid: 'f'.repeat(40) });
    const dep = ledger.get(r.tasks[0].taskId!)!;
    await ledger.update({ id: dep.id, status: 'review_requested', actor: { kind: 'worker', workspaceId: dep.taskWorkspaceId }, expectedRev: dep.rev });
    await svc.drainDeferredLaunches();
    expect(w.resolveHeadBase).toHaveBeenCalledTimes(2);
    expect(w.resolveBase).not.toHaveBeenCalled();
    expect(w.createWorktree.mock.calls[1][1]).toBe('f'.repeat(40));
  });
});

describe('FanOutService — the worker line of a task that may start tasks (#3021)', () => {
  it('asks the renderer for a parent line only when main says the task may fan out', async () => {
    const { parentWt } = parentRig();
    for (const may of [false, true]) {
      const renderer = rendererFake();
      const worktrees = new TaskWorktreeManager({ worktreesRoot: path.join(root, `worktrees-${may}`) });
      const svc = new FanOutService({ daemon: daemonFake(), renderer, worktrees, ledger, autonomy: async () => undefined, childMayFanOut: () => may });
      const res = await svc.start({ ...req, idempotencyKey: `line-${may}`, titles: [`line work ${may}`], repoPath: parentWt, baseAtCallerHead: true, caller: { kind: 'pane', paneId: 'p-parent' } });
      expect(res.tasks[0].ok).toBe(true);
      const params = (renderer.spawnWorkspace as ReturnType<typeof vi.fn>).mock.calls[0][0] as { workerCanFanOut?: true };
      expect(params.workerCanFanOut).toBe(may ? true : undefined);
    }
  });
});
