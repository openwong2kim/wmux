// A fan-out task's tree on its stamp and ledger row (#3021 PR1). A task two or
// more levels down gets root, ancestors, depth and its write scope on the
// row's dispatch; a task of a root workspace gets none of them, so its row
// reads exactly as before.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FanOutService, type FanOutDaemonPort } from '../FanOutService';
import type { TaskWorktreeManager, TaskWorktreePlan } from '../TaskWorktreeManager';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import { setTaskLedgerForTests } from '../../deck/taskLedgerHost';
import { FanOutGuards, setFanOutGuardsForTests } from '../fanoutGuards';

let root: string;
let ledger: TaskLedger;
let guards: FanOutGuards;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-fanout-lineage-'));
  guards = new FanOutGuards({ dir: root, countLiveTasks: () => 0, ledgerTaskOwner: () => null, depthSetting: () => 3 });
  setFanOutGuardsForTests(guards);
  ledger = new TaskLedger({ dir: path.join(root, 'ledger') });
  setTaskLedgerForTests(ledger);
});
afterEach(() => {
  setTaskLedgerForTests(null);
  setFanOutGuardsForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function rig() {
  const plan = (slug: string): TaskWorktreePlan => ({
    repoRoot: '/repo', repoHash: 'h', taskSlug: slug,
    worktreePath: path.join(root, 'wt', slug), branch: `wtask/${slug}`, metaDir: path.join(root, 'meta', slug),
  });
  const worktrees = {
    preflight: vi.fn(async (_r: string, _t: string, taskId: string) => ({ ok: true as const, plan: plan(taskId.slice(-8)) })),
    createWorktree: vi.fn(async (p: TaskWorktreePlan) => ({ ok: true as const, worktreePath: p.worktreePath, branch: p.branch })),
    resolveBase: vi.fn(async () => ({ oid: 'c'.repeat(40), ref: 'refs/remotes/origin/main' })),
    resolveHeadBase: vi.fn(async () => ({ oid: 'd'.repeat(40) })),
    removeWorktree: vi.fn(async () => ({ ok: true as const })),
    readOriginPin: vi.fn(async (): Promise<string | undefined> => undefined),
  };
  let seq = 0;
  let ws = 0;
  const daemon: FanOutDaemonPort = {
    rpc: vi.fn(async (method: string) => {
      if (method === 'task.mission.start') {
        seq++;
        return { ok: true, taskId: `wtask-t-${seq}0000000`, channelId: `ch-${seq}` };
      }
      return { ok: true };
    }),
  };
  const svc = new FanOutService({
    daemon,
    renderer: { spawnWorkspace: vi.fn(async () => ({ workspaceId: `ws-task-${++ws}`, ptyId: `pty-${ws}` })) },
    worktrees: worktrees as unknown as TaskWorktreeManager,
    wiringRetryDelaysMs: [0, 0],
  });
  return svc;
}

const request = (owner: string, extra: Record<string, unknown> = {}) => ({
  idempotencyKey: `${owner}::k`,
  prompt: 'work',
  titles: ['one', 'two'],
  repoPath: '/repo',
  agentCmd: 'claude',
  verifiedWorkspaceId: owner,
  caller: { kind: 'pane' as const, paneId: 'p1' },
  ...extra,
});

describe('FanOutService — a task\'s tree on its stamp and row', () => {
  it('a task of a task: root, ancestors, depth and scope on the dispatch, and on the stamp', async () => {
    guards.markTask('ws-mid', 'ws-root');
    guards.recordTaskScope('ws-mid', ['src']);
    const res = await rig().start(request('ws-mid', { files: [['src/a'], ['src/b']] }));
    expect(res.ok).toBe(true);
    const rows = ledger.list({ ownerWorkspaceId: 'ws-mid' });
    expect(rows).toHaveLength(2);
    const byWs = Object.fromEntries(rows.map((r) => [r.taskWorkspaceId, r.dispatch]));
    expect(byWs['ws-task-1']).toMatchObject({ root: 'ws-root', ancestors: ['ws-mid', 'ws-root'], depth: 2, files: ['src/a'] });
    expect(byWs['ws-task-2']).toMatchObject({ root: 'ws-root', depth: 2, files: ['src/b'] });
    expect(guards.lineageFieldsOf('ws-task-1')).toMatchObject({ root: 'ws-root', depth: 2, maxDepth: 3, files: ['src/a'] });
    await ledger.flush();
    expect(new TaskLedger({ dir: path.join(root, 'ledger') }).get(rows[0].id)?.dispatch).toEqual(rows[0].dispatch);
  });

  it('a child given no scope inherits its parent\'s', async () => {
    guards.markTask('ws-mid', 'ws-root');
    guards.recordTaskScope('ws-mid', ['src']);
    await rig().start(request('ws-mid'));
    for (const row of ledger.list({ ownerWorkspaceId: 'ws-mid' })) expect(row.dispatch?.files).toEqual(['src']);
  });

  it('depth 1 unchanged: a root workspace\'s task row carries no tree fields', async () => {
    await rig().start(request('ws-root', { files: [['src/a'], ['src/b']] }));
    const rows = ledger.list({ ownerWorkspaceId: 'ws-root' });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.dispatch?.origin).toEqual({ kind: 'pane' });
      expect(Object.keys(row.dispatch ?? {}).filter((k) => ['root', 'ancestors', 'depth', 'files'].includes(k))).toEqual([]);
    }
    // The stamp (main's own store) still records the tree.
    expect(guards.lineageFieldsOf('ws-task-1')).toMatchObject({ root: 'ws-root', depth: 1, files: ['src/a'] });
  });

  it('a task\'s task records level 2 on its row even when its stamp cannot be read back', async () => {
    guards.markTask('ws-mid', 'ws-root');
    vi.spyOn(guards, 'lineageFieldsOf').mockImplementation(() => {
      throw new Error('torn');
    });
    await rig().start(request('ws-mid', { baseAtCallerHead: true }));
    const rows = ledger.list({ ownerWorkspaceId: 'ws-mid' });
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.dispatch?.depth).toBe(2);
  });
});
