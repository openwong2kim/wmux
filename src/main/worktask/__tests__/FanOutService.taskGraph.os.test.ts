// files / dependsOn on a fan-out: the scope reaches the worker's prompt, and a
// dependent task is spawned only after its dependency hands in its work.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FanOutService, type FanOutDaemonPort, type FanOutRendererPort, type WorkerTempDirPort } from '../FanOutService';
import type { TaskWorktreePlan } from '../TaskWorktreeManager';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import { setTaskLedgerForTests } from '../../deck/taskLedgerHost';
import { FanOutGuards, setFanOutGuardsForTests } from '../fanoutGuards';
import { AGREED_FILES_PUSH_NOTE, AGREED_FILES_READING, allowedFilesOf, pathsOutsideAgreed } from '../../../shared/agreedFiles';

let root: string;
let ledger: TaskLedger;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-fanout-graph-'));
  setFanOutGuardsForTests(new FanOutGuards({ dir: root, countLiveTasks: () => 0, ledgerTaskOwner: () => null }));
  ledger = new TaskLedger({ dir: root });
  setTaskLedgerForTests(ledger);
});
afterEach(() => {
  setFanOutGuardsForTests(null);
  setTaskLedgerForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function plan(slug: string): TaskWorktreePlan {
  return {
    repoRoot: '/repo',
    repoHash: 'h',
    taskSlug: slug,
    worktreePath: path.join(root, 'wt', slug),
    branch: `wtask/${slug}`,
    metaDir: path.join(root, 'meta', slug),
  };
}

function makeService(opts: {
  dependencyWaitMs?: number;
  hold?: (n: number) => Promise<void>;
  workerTempDirs?: WorkerTempDirPort;
  failSpawnAt?: number;
} = {}) {
  let oid = 0;
  const worktrees = {
    preflight: vi.fn(async (_r: string, _t: string, taskId: string) => ({ ok: true as const, plan: plan(taskId.slice(-8)) })),
    createWorktree: vi.fn(async (p: TaskWorktreePlan, _baseOid?: string) => ({ ok: true as const, worktreePath: p.worktreePath, branch: p.branch })),
    removeWorktree: vi.fn(async () => ({ ok: true as const })),
    // Each resolve is a new fetch: a late task must see a later origin commit.
    resolveBase: vi.fn(async () => ({ oid: String(++oid).repeat(40).slice(0, 40), ref: 'refs/remotes/origin/main' })),
  };
  let seq = 0;
  const daemon: FanOutDaemonPort = {
    rpc: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'task.mission.start') {
        seq++;
        return { ok: true, taskId: `wtask-t-${seq}0000000`, channelId: `ch-${seq}` };
      }
      if (method === 'task.mission.update') return { ok: true, taskId: params['taskId'] };
      return { ok: true };
    }),
  };
  const spawned: Array<{ name: string; initialCommand: string; env?: Record<string, string> }> = [];
  let ws = 0;
  const renderer: FanOutRendererPort = {
    spawnWorkspace: vi.fn(async (p) => {
      await opts.hold?.(spawned.length);
      if (opts.failSpawnAt === spawned.length) {
        spawned.push(p);
        return { error: 'attach failed' };
      }
      spawned.push(p);
      ws++;
      return { workspaceId: `ws-task-${ws}`, ptyId: `pty-${ws}` };
    }),
  };
  const service = new FanOutService({ daemon, renderer, worktrees: worktrees as any, ledger, autonomy: async () => undefined, dependencyWaitMs: opts.dependencyWaitMs, workerTempDirs: opts.workerTempDirs });
  return { service, worktrees, spawned };
}

const req = {
  idempotencyKey: 'graph-1',
  prompt: 'shared',
  titles: ['Build API', 'Build UI'],
  repoPath: '/repo',
  agentCmd: 'claude',
  verifiedWorkspaceId: 'ws-owner',
};

describe('FanOutService task graph', () => {
  it('refuses overlapping write scopes before anything spawns', async () => {
    const { service, spawned } = makeService();
    const r = await service.start({ ...req, files: [['src/api/**'], ['src/api/routes.ts']] });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/overlaps/);
    expect(spawned).toHaveLength(0);
  });

  it('states the write scope in the worker prompt', async () => {
    const { service } = makeService();
    const r = await service.start({ ...req, files: [['src/api/**'], ['src/ui/**']] });
    expect(r.ok).toBe(true);
    const prompt = fs.readFileSync(path.join(plan(r.tasks[0].taskId!.slice(-8)).metaDir, 'prompt.md'), 'utf8');
    expect(prompt).toContain('## Your write scope');
    expect(prompt).toContain('`src/api/**`');
    expect(prompt).not.toContain('src/ui/**');
  });

  it('a bot task\'s row holds the list its prompt names, the prompt and the push read it alike, and a list the owner read is marked', async () => {
    const { service } = makeService();
    const files = [['src/api/**', 'docs/*.md'], ['src/ui']];
    const bot = { kind: 'bot' as const, botId: 'bot-0000aaaa', tainted: false };
    const r = await service.start({ ...req, caller: bot, files });
    expect(r.ok).toBe(true);
    const prompts = r.tasks.map((t) => fs.readFileSync(path.join(plan(t.taskId!.slice(-8)).metaDir, 'prompt.md'), 'utf8'));
    for (const [k, t] of r.tasks.entries()) {
      const d = ledger.get(t.taskId!)?.dispatch;
      expect(d).toMatchObject({ files: files[k] });
      expect(d).not.toHaveProperty('filesShown');
      expect(d).not.toHaveProperty('depth');
      // The entries the worker reads are the ones the push compares with ...
      const told = /matching: (.*?) \(relative/.exec(prompts[k])![1].split(', ').map((s) => s.slice(1, -1));
      expect(told).toEqual(allowedFilesOf(d));
      // ... read the way the prompt says.
      expect(prompts[k]).toContain(AGREED_FILES_READING);
      expect(prompts[k]).toContain(AGREED_FILES_PUSH_NOTE.trim());
    }
    const told = allowedFilesOf(ledger.get(r.tasks[0].taskId!)?.dispatch);
    expect(pathsOutsideAgreed(told, ['src/api/x/a.ts', 'docs/a.md', 'docs/img/a.md', 'src/ui/a.ts'].map((p) => ({ path: p, added: false })), false).map((c) => c.path)).toEqual(['docs/img/a.md', 'src/ui/a.ts']);
    const shown = await service.start({ ...req, idempotencyKey: 'graph-shown', caller: bot, files, keyPermit: 'kp-1' });
    expect(ledger.get(shown.tasks[0].taskId!)?.dispatch).toMatchObject({ files: files[0], filesShown: true });
    // Another caller's worker is told the list, not that its push is held to it.
    const own = await service.start({ ...req, idempotencyKey: 'graph-own', files });
    expect(fs.readFileSync(path.join(plan(own.tasks[0].taskId!.slice(-8)).metaDir, 'prompt.md'), 'utf8')).not.toContain(AGREED_FILES_PUSH_NOTE.trim());
  });

  it('a bot task with a list that branched from the local HEAD records that commit; one with no list records none, as before', async () => {
    const { service, worktrees } = makeService();
    const localHead = 'e'.repeat(40);
    worktrees.resolveBase.mockResolvedValue({ warning: 'no origin default' } as never);
    worktrees.createWorktree.mockImplementation(async (p: TaskWorktreePlan) => ({ ok: true as const, worktreePath: p.worktreePath, branch: p.branch, branchOid: localHead }));
    const caller = { kind: 'bot' as const, botId: 'bot-0000aaaa', tainted: false };
    const listed = await service.start({ ...req, caller, files: [['src'], ['docs']] });
    expect(ledger.get(listed.tasks[0].taskId!)?.dispatch).toMatchObject({ files: ['src'], baseOid: localHead });
    const plain = await service.start({ ...req, idempotencyKey: 'graph-plain', caller });
    expect(ledger.get(plain.tasks[0].taskId!)?.dispatch).not.toHaveProperty('baseOid');
  });

  it('spawns a dependent task only after its dependency requests review, from a fresh base', async () => {
    const { service, worktrees, spawned } = makeService();
    const launched: string[] = [];
    const r = await service.start({ ...req, dependsOn: [[], [0]], onDeferredLaunch: (t, info) => launched.push(`${t.title}:${info.remaining}`) });
    expect(r.ok).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(r.tasks[1].pending).toEqual({ waitingOn: [0] });
    expect(r.warnings?.some((w) => w.includes('wait for their dependencies'))).toBe(true);

    const dep = ledger.get(r.tasks[0].taskId!)!;
    // `working` → `input_required` is not done: still waiting.
    await ledger.update({ id: dep.id, status: 'input_required', actor: { kind: 'worker', workspaceId: dep.taskWorkspaceId }, expectedRev: dep.rev });
    await service.drainDeferredLaunches();
    expect(spawned).toHaveLength(1);

    await ledger.update({ id: dep.id, status: 'review_requested', actor: { kind: 'worker', workspaceId: dep.taskWorkspaceId }, expectedRev: dep.rev + 1 });
    await service.drainDeferredLaunches();
    expect(spawned).toHaveLength(2);
    expect(launched).toEqual(['Build UI:0']);
    // The cached result is updated in place, so a re-poll shows the launch.
    const again = await service.start(req);
    expect(again.tasks[1].pending).toBeUndefined();
    expect(again.tasks[1].ok).toBe(true);
    // Base fetched again at launch, not reused from the first wave.
    expect(worktrees.resolveBase).toHaveBeenCalledTimes(2);
    expect(worktrees.createWorktree.mock.calls[1][1]).toBe('2'.repeat(40));
    const prompt = fs.readFileSync(path.join(plan(again.tasks[1].taskId!.slice(-8)).metaDir, 'prompt.md'), 'utf8');
    expect(prompt).toContain(`branch \`${r.tasks[0].branch}\``);
  });

  it('drops a dependent task when its dependency is cancelled', async () => {
    const { service, spawned } = makeService();
    const r = await service.start({ ...req, dependsOn: [[], [0]] });
    await ledger.closeTask(r.tasks[0].taskId!);
    await service.drainDeferredLaunches();
    expect(spawned).toHaveLength(1);
    expect(r.tasks[1].pending).toBeUndefined();
    expect(r.tasks[1].error).toMatch(/dependency \(index 0\) was cancelled/);
  });

  it('keeps a failed dependency retryable and releases each downstream task after its own dependency reports', async () => {
    const { service, spawned } = makeService();
    const settled = vi.fn();
    const r = await service.start({ ...req, titles: ['Build API', 'Build UI', 'Verify UI'], dependsOn: [[], [0], [1]], onDeferredLaunch: settled });
    const dep = ledger.get(r.tasks[0].taskId!)!;
    expect((await ledger.update({ id: dep.id, status: 'failed', actor: { kind: 'worker', workspaceId: dep.taskWorkspaceId }, expectedRev: dep.rev })).ok).toBe(true);
    await service.drainDeferredLaunches();
    expect(spawned).toHaveLength(1);
    expect(r.tasks[1].pending).toEqual({ waitingOn: [0] });
    expect(r.tasks[2].pending).toEqual({ waitingOn: [1] });
    expect(settled).not.toHaveBeenCalled();
    const retry = await ledger.update({ id: dep.id, status: 'working', actor: { kind: 'brain', workspaceId: 'ws-owner' }, expectedRev: ledger.get(dep.id)!.rev });
    expect(retry.ok).toBe(true);
    await service.drainDeferredLaunches();
    expect(spawned).toHaveLength(1);
    expect((await ledger.update({ id: dep.id, status: 'review_requested', actor: { kind: 'worker', workspaceId: dep.taskWorkspaceId }, expectedRev: ledger.get(dep.id)!.rev })).ok).toBe(true);
    await service.drainDeferredLaunches();
    expect(spawned).toHaveLength(2);
    expect(r.tasks[1].pending).toBeUndefined();
    expect(r.tasks[2].pending).toEqual({ waitingOn: [1] });
    const next = ledger.get(r.tasks[1].taskId!)!;
    expect((await ledger.update({ id: next.id, status: 'review_requested', actor: { kind: 'worker', workspaceId: next.taskWorkspaceId }, expectedRev: next.rev })).ok).toBe(true);
    await service.drainDeferredLaunches();
    expect(spawned).toHaveLength(3);
    expect(r.tasks.every((t) => t.ok && !t.pending)).toBe(true);
    expect(settled.mock.calls.map(([task, info]) => [task.index, info.remaining])).toEqual([[1, 1], [2, 0]]);
  });

  it('cancelling a failed dependency drops its dependent even while another dependency is still working', async () => {
    const { service, spawned } = makeService();
    const r = await service.start({ ...req, titles: ['Build API', 'Build DB', 'Build UI'], dependsOn: [[], [], [0, 1]] });
    const dep = ledger.get(r.tasks[1].taskId!)!;
    expect((await ledger.update({ id: dep.id, status: 'failed', actor: { kind: 'worker', workspaceId: dep.taskWorkspaceId }, expectedRev: dep.rev })).ok).toBe(true);
    await service.drainDeferredLaunches();
    expect(r.tasks[2].pending).toEqual({ waitingOn: [0, 1] });
    await ledger.closeTask(dep.id);
    await service.drainDeferredLaunches();
    expect(spawned).toHaveLength(2);
    expect(r.tasks[2].pending).toBeUndefined();
    expect(r.tasks[2].error).toMatch(/dependency \(index 1\) was cancelled/);
  });

  it('drops on a cancelled dependency even while another dependency is still working', async () => {
    const { service, spawned } = makeService();
    const r = await service.start({ ...req, titles: ['A', 'B', 'C'], dependsOn: [[], [], [0, 1]] });
    await ledger.closeTask(r.tasks[1].taskId!);
    await service.drainDeferredLaunches();
    expect(spawned).toHaveLength(2);
    expect(r.tasks[2].error).toMatch(/index 1\) was cancelled/);
  });

  it('re-checks a queued task when its turn comes, and lets the owner cancel it', async () => {
    // B and C both wait on A. B's spawn is held; while it is, A is sent back
    // to work, so C — queued behind B — must not spawn when its turn comes.
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    const { service, spawned } = makeService({ hold: async (n) => (n === 1 ? held : undefined) });
    const r = await service.start({ ...req, titles: ['A', 'B', 'C'], dependsOn: [[], [0], [0]] });
    const dep = ledger.get(r.tasks[0].taskId!)!;
    await ledger.update({ id: dep.id, status: 'review_requested', actor: { kind: 'worker', workspaceId: dep.taskWorkspaceId }, expectedRev: 1 });
    await ledger.update({ id: dep.id, status: 'working', actor: { kind: 'brain', workspaceId: 'ws-owner' }, expectedRev: 2 });
    release();
    await service.drainDeferredLaunches();
    expect(spawned.map((p) => p.name)).toEqual(['wtask: A', 'wtask: B']);
    expect(r.tasks[2].pending).toBeDefined();
    expect(service.cancelDependents('graph-1', 'owner said stop')).toBe(1);
    expect(r.tasks[2].error).toMatch(/owner said stop/);
    expect(service.cancelDependents('graph-1', 'again')).toBeNull();
  });

  it('drops waiting tasks at the wait deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { service, spawned } = makeService({ dependencyWaitMs: 1000 });
      const r = await service.start({ ...req, dependsOn: [[], [0]] });
      vi.advanceTimersByTime(1001);
      expect(r.tasks[1].error).toMatch(/did not finish within/);
      expect(spawned).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('FanOutService task graph — private temp dir on a late launch', () => {
  function tempPort() {
    const created: string[] = [];
    const registered: Array<[string, string]> = [];
    const removed: string[] = [];
    const port: WorkerTempDirPort = {
      create: () => {
        const dir = `/tmp/wmux-task-${created.length + 1}`;
        created.push(dir);
        return dir;
      },
      register: (owner, dir) => registered.push([owner, dir]),
      remove: (dir) => removed.push(dir),
    };
    return { port, created, registered, removed };
  }

  async function release(service: FanOutService, taskId: string): Promise<void> {
    const dep = ledger.get(taskId)!;
    await ledger.update({ id: dep.id, status: 'review_requested', actor: { kind: 'worker', workspaceId: dep.taskWorkspaceId }, expectedRev: dep.rev });
    await service.drainDeferredLaunches();
  }

  it('gives a dependent task its own dir when it launches late, and registers it under its workspace', async () => {
    const temp = tempPort();
    const { service, spawned } = makeService({ workerTempDirs: temp.port });
    const r = await service.start({ ...req, idempotencyKey: 'graph-tmp-1', dependsOn: [[], [0]] });
    expect(temp.created).toHaveLength(1);
    await release(service, r.tasks[0].taskId!);
    expect(spawned).toHaveLength(2);
    expect(temp.created).toHaveLength(2);
    const [first, late] = temp.created;
    expect(spawned[1].env).toMatchObject({ TMPDIR: late, TMP: late, TEMP: late });
    expect(temp.registered).toEqual([['ws-task-1', first], ['ws-task-2', late]]);
    expect(temp.removed).toEqual([]);
  });

  it('hands a failed late spawn\'s dir to the sweep under its task id', async () => {
    const temp = tempPort();
    const { service } = makeService({ workerTempDirs: temp.port, failSpawnAt: 1 });
    const r = await service.start({ ...req, idempotencyKey: 'graph-tmp-2', dependsOn: [[], [0]] });
    await release(service, r.tasks[0].taskId!);
    const again = await service.start({ ...req, idempotencyKey: 'graph-tmp-2' });
    expect(again.tasks[1].ok).toBe(false);
    const [, late] = temp.created;
    expect(temp.registered).toContainEqual([`task:${again.tasks[1].taskId}`, late]);
    expect(temp.removed).toEqual([]);
  });
});
