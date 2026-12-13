// ─── task.gate.* / task.adopt / task.close / task.pr — the wire trust boundary ─
//
// These five methods let a non-human close tasks, write to repositories and open
// PRs, so what is pinned here is the REFUSALS: a remote caller, a stated
// identity, a task someone else owns, a task that never materialized. The happy
// paths are asserted only to the extent of "the same service the GUI drives was
// called with server-derived arguments" — the services' own behaviour (close
// ordering, gh gates) is pinned in their own tests.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../workspace/ptyOwnership', () => ({ resolvePtyOwnerWorkspace: vi.fn() }));
vi.mock('../../../git/git', () => ({ git: vi.fn() }));
vi.mock('../_bridge', () => ({ sendToRenderer: vi.fn() }));

import { resolvePtyOwnerWorkspace } from '../../../workspace/ptyOwnership';
import { git } from '../../../git/git';
import { sendToRenderer } from '../_bridge';
import {
  parseGitLog,
  parseGitStatus,
  registerWorktaskRpc,
  TASK_GIT_LOG_MAX,
  WORKTASK_RPC_METHODS,
  TASK_APPROVALS_MAX_PENDING_PER_WORKSPACE,
  type TaskApprovalOutcome,
  type TaskApprovalPort,
  type WorktaskExec,
  type WorktaskRpcDeps,
  type NestedAdoptPorts,
} from '../worktask.rpc';
import type { RpcContext } from '../../../../shared/rpc';
import type { RpcRouter } from '../../RpcRouter';
import type { TaskAdoptService } from '../../../worktask/TaskAdoptService';
import type { TaskCloseService } from '../../../worktask/TaskCloseService';
import type { TaskGateRunner } from '../../../worktask/TaskGateRunner';
import type { TaskPrService } from '../../../worktask/TaskPrService';

const LOCAL: RpcContext = { origin: 'local' };
const CALLER_WS = 'ws-caller';
/** Where the calling terminal is, and therefore the repository the read methods
 *  answer for when no task is named. */
const CALLER_CWD = '/repo/main/src';
const CALLER_REPO = '/repo/main';
const TASK = {
  id: 'wtask-1',
  title: 'lane one',
  status: 'open' as const,
  branch: 'wtask/lane-one',
  worktreePath: '/wt/lane-one',
};

type Handler = (params: Record<string, unknown>, ctx?: RpcContext) => Promise<Record<string, unknown>>;

interface Harness {
  call: (method: string, params: Record<string, unknown>, ctx?: RpcContext) => Promise<Record<string, unknown>>;
  exec: ReturnType<typeof vi.fn>;
  closeTask: ReturnType<typeof vi.fn>;
  createPr: ReturnType<typeof vi.fn>;
  adopt: ReturnType<typeof vi.fn>;
  adoptNested: ReturnType<typeof vi.fn>;
  gateRun: ReturnType<typeof vi.fn>;
  gateCancel: ReturnType<typeof vi.fn>;
  requestApproval: ReturnType<typeof vi.fn>;
  callerCwd: ReturnType<typeof vi.fn>;
  missionListParams: () => Record<string, unknown> | undefined;
}

function harness(opts?: {
  tasks?: unknown[];
  ownerWorkspaceId?: string | null;
  onDisk?: boolean;
  exec?: WorktaskExec;
  /** 'throw' = transport failure, 'not-ok' = the daemon refusing. */
  missionList?: 'throw' | 'not-ok';
  /** How the human answers the close/pr prompt. Defaults to approved so the
   *  refusal tests below still see the gates they are about. */
  approval?: TaskApprovalOutcome;
  /** Full control of the prompt (dedupe / cap tests hold it open). */
  requestApproval?: TaskApprovalPort;
  /** The calling terminal's cwd, for the reads that name no task. */
  callerCwd?: (workspaceId: string, senderPtyId: string) => Promise<string>;
  /** Use the real renderer surface lookup: pty-1's surface reports this cwd. */
  surfaceCwd?: string;
  /** Host platform the handler resolves paths for. Defaults to the real one. */
  platform?: NodeJS.Platform;
  /** What daemon.listSessions answers. */
  sessions?: unknown[];
  /** #3021 nested adopt reads. Default: the caller is a workspace no task
   *  started, so nothing reads a real lineage store. */
  nestedAdopt?: Partial<NestedAdoptPorts>;
  /** A nested task's work is on the caller's branch (TaskCloseService). */
  workOnBranch?: boolean | null;
  /** Per worktree: whether its work is on its parent's branch. */
  workOnBranchOf?: (worktreePath: string) => boolean;
  /** #3021: the tasks each workspace started ('throw': that read fails). */
  tasksByOwner?: Record<string, unknown[] | 'throw'>;
  /** #3021: the open-task read's ledger and nesting switch. Default: off. */
  ownTasks?: WorktaskRpcDeps['ownTasks'];
  nestedClose?: WorktaskRpcDeps['nestedClose'];
  notifyOrphaned?: WorktaskRpcDeps['notifyOrphaned'];
}): Harness {
  const handlers = new Map<string, Handler>();
  const router = { register: (m: string, h: Handler) => handlers.set(m, h) } as unknown as RpcRouter;

  const closeTask = vi.fn(async () => ({ ok: true, taskId: TASK.id, archivePending: false }));
  const createPr = vi.fn(async () => ({ ok: true, prUrl: 'https://example.test/pr/1' }));
  const adopt = vi.fn(async () => ({ ok: true, taskId: TASK.id, targetRepo: '/repo', files: ['a.ts'] }));
  const adoptNested = vi.fn(async () => ({ ok: true, taskId: TASK.id, targetRepo: '/wt/parent', files: ['a.ts'], base: 'b', commit: 'abc1234' }));
  const gateRun = vi.fn(async () => ({
    ok: true,
    status: 'completed',
    taskId: TASK.id,
    result: { exitCode: 0, tail: '', at: 1, command: 'npm test' },
    recorded: true,
  }));
  const gateCancel = vi.fn(() => true);

  let missionParams: Record<string, unknown> | undefined;
  const daemon = {
    rpc: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'daemon.listSessions' && opts?.sessions) return opts.sessions;
      if (method !== 'task.mission.list') throw new Error(`unexpected daemon rpc: ${method}`);
      missionParams = params;
      if (opts?.missionList === 'throw') throw new Error('daemon socket closed');
      if (opts?.missionList === 'not-ok') return { ok: false, error: { message: 'mission log unavailable' } };
      const byOwner = opts?.tasksByOwner?.[params.verifiedWorkspaceId as string];
      if (byOwner === 'throw') throw new Error('daemon socket closed');
      if (byOwner) return { ok: true, tasks: byOwner };
      if (opts?.tasksByOwner) return { ok: true, tasks: [] };
      return { ok: true, tasks: opts?.tasks ?? [TASK] };
    }),
  };

  // Every `git rev-parse` in the close path answers with the parent repo, so
  // the repo derivation succeeds and the close service is reached.
  vi.mocked(git).mockResolvedValue({ stdout: '/repo\n', stderr: '', code: 0 });

  const owner = opts?.ownerWorkspaceId === undefined ? CALLER_WS : opts.ownerWorkspaceId;
  vi.mocked(resolvePtyOwnerWorkspace).mockImplementation(async () => owner);

  const exec = vi.fn(
    opts?.exec ??
      (async (_cmd: 'git' | 'gh', args: string[]) =>
        args[0] === 'rev-parse' && args.includes('--show-toplevel')
          ? { stdout: `${CALLER_REPO}\n`, stderr: '', code: 0 }
          : { stdout: '', stderr: '', code: 0 }),
  );
  const requestApproval = vi.fn(
    opts?.requestApproval ?? (async () => opts?.approval ?? ('approved' as TaskApprovalOutcome)),
  );

  const callerCwd = vi.fn(opts?.callerCwd ?? (async () => CALLER_CWD));

  const deps: WorktaskRpcDeps = {
    daemon,
    exec: exec as unknown as WorktaskExec,
    requestApproval,
    callerCwd: opts?.surfaceCwd === undefined ? callerCwd : undefined,
    platform: opts?.platform,
    getWindow: () => null,
    close: { closeTask, nestedWorkOnBranch: vi.fn(async (wt: string) => (opts?.workOnBranchOf ? opts.workOnBranchOf(wt) : opts?.workOnBranch ?? true)) } as unknown as TaskCloseService,
    pr: { createPr } as unknown as TaskPrService,
    adopt: { adopt, adoptNested } as unknown as TaskAdoptService,
    gate: { run: gateRun, cancel: gateCancel } as unknown as TaskGateRunner,
    fileExists: () => opts?.onDisk !== false,
    nestedAdopt: { enabled: () => false, ownerOf: () => null, ...opts?.nestedAdopt },
    ownTasks: { enabled: () => false, rowOf: () => null, ...opts?.ownTasks },
    ...(opts?.nestedClose ? { nestedClose: opts.nestedClose } : {}),
    ...(opts?.notifyOrphaned ? { notifyOrphaned: opts.notifyOrphaned } : {}),
  };
  if (opts?.surfaceCwd !== undefined) {
    const cwd = opts.surfaceCwd;
    vi.mocked(sendToRenderer).mockImplementation(async (_win, method: string) => {
      if (method === 'surface.list') return [{ ptyId: 'pty-1', cwd }];
      throw new Error(`unexpected renderer call: ${method}`);
    });
  }
  registerWorktaskRpc(router, deps);

  return {
    call: async (method, params, ctx = LOCAL) => {
      const h = handlers.get(method);
      if (!h) throw new Error(`${method} was not registered`);
      return h(params, ctx);
    },
    closeTask,
    createPr,
    adopt,
    adoptNested,
    gateRun,
    gateCancel,
    exec,
    requestApproval,
    callerCwd,
    missionListParams: () => missionParams,
  };
}

/** The two reads that also answer for the caller's own repository. */
const CALLER_REPO_METHODS = ['task.git.status', 'task.git.log'] as const;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('registration', () => {
  it('registers exactly the contracted methods', () => {
    const handlers = new Map<string, Handler>();
    const router = { register: (m: string, h: Handler) => handlers.set(m, h) } as unknown as RpcRouter;
    registerWorktaskRpc(router, {
      daemon: { rpc: vi.fn() },
      getWindow: () => null,
      close: {} as TaskCloseService,
      pr: {} as TaskPrService,
      adopt: {} as TaskAdoptService,
      gate: {} as TaskGateRunner,
    });
    expect([...handlers.keys()].sort()).toEqual([...WORKTASK_RPC_METHODS].sort());
  });
});

describe.each(WORKTASK_RPC_METHODS)('%s — shared gates', (method) => {
  it('refuses a non-local origin', async () => {
    const h = harness();
    const res = await h.call(method, { taskId: TASK.id }, { origin: 'remote' } as RpcContext);
    expect(res).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
  });

  it('refuses a caller-stated verifiedWorkspaceId instead of ignoring it', async () => {
    const h = harness();
    const res = await h.call(method, { taskId: TASK.id, senderPtyId: 'pty-1', verifiedWorkspaceId: 'ws-other' });
    expect(res).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(String((res.error as { message: string }).message)).toContain('verifiedWorkspaceId');
  });

  it('refuses a caller whose identity cannot be resolved', async () => {
    const h = harness({ ownerWorkspaceId: null });
    const res = await h.call(method, { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
  });

  it('requires a taskId, unless it is one of the two caller-repo reads', async () => {
    const h = harness();
    const res = await h.call(method, { senderPtyId: 'pty-1' });
    if ((CALLER_REPO_METHODS as readonly string[]).includes(method)) {
      expect(res).toMatchObject({ ok: true, target: 'caller-repo', repoRoot: CALLER_REPO });
    } else {
      expect(res).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    }
  });

  it('reports an unknown task and a foreign task identically (owner-scoped list)', async () => {
    const unknown = await harness({ tasks: [] }).call(method, { taskId: 'wtask-nope', senderPtyId: 'pty-1' });
    const foreign = await harness({ tasks: [] }).call(method, { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(unknown).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(foreign).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('scopes the ownership lookup to the resolved workspace', async () => {
    const h = harness();
    await h.call(method, { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(h.missionListParams()).toEqual({ verifiedWorkspaceId: CALLER_WS });
  });

  it('takes the commander binding over a stated senderPtyId', async () => {
    const h = harness();
    await h.call(method, { taskId: TASK.id, senderPtyId: 'pty-someone-else' }, {
      origin: 'local',
      commanderWorkspace: CALLER_WS,
    } as RpcContext);
    expect(h.missionListParams()).toEqual({ verifiedWorkspaceId: CALLER_WS });
    expect(vi.mocked(resolvePtyOwnerWorkspace)).not.toHaveBeenCalled();
  });
});

describe('task.gate.run', () => {
  it('runs the gate in the task worktree as a system actor', async () => {
    const h = harness();
    const res = await h.call('task.gate.run', { taskId: TASK.id, senderPtyId: 'pty-1' });
    // The wmux.json trust verdict is keyed by the parent repository, never by a
    // wtask/ worktree the daemon minted (which has no trust record at all, so
    // the whole verify branch was dead).
    expect(h.gateRun).toHaveBeenCalledWith({
      taskId: TASK.id,
      worktreePath: TASK.worktreePath,
      systemWorkspaceId: 'ws-daemon',
      projectRoot: '/repo',
    });
    expect(res).toMatchObject({ ok: true, status: 'completed', title: TASK.title });
  });

  it('refuses a task with no worktree on disk instead of failing inside git', async () => {
    const h = harness({ onDisk: false });
    const res = await h.call('task.gate.run', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    expect(h.gateRun).not.toHaveBeenCalled();
  });

  it('passes a busy verdict through as an answer, not an error envelope', async () => {
    const h = harness();
    h.gateRun.mockResolvedValueOnce({ ok: false, status: 'busy', taskId: TASK.id });
    const res = await h.call('task.gate.run', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, status: 'busy' });
  });
});

describe('task.gate.cancel', () => {
  it('reports whether anything was actually cancelled', async () => {
    const h = harness();
    expect(await h.call('task.gate.cancel', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({
      ok: true,
      cancelled: true,
    });
    h.gateCancel.mockReturnValueOnce(false);
    expect(await h.call('task.gate.cancel', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({
      ok: true,
      cancelled: false,
    });
  });
});

describe('task.adopt', () => {
  it('adopts the whole task worktree', async () => {
    const h = harness();
    const res = await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(h.adopt).toHaveBeenCalledWith({
      taskId: TASK.id,
      worktreePath: TASK.worktreePath,
      commit: false,
      title: TASK.title,
    });
    expect(res).toMatchObject({ ok: true, files: ['a.ts'] });
  });

  it('passes commit: true through, with the title from the SERVER projection row', async () => {
    const h = harness();
    await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1', commit: true, title: 'spoofed' });
    expect(h.adopt).toHaveBeenCalledWith({
      taskId: TASK.id,
      worktreePath: TASK.worktreePath,
      commit: true,
      title: TASK.title,
    });
  });

  it('refuses a non-boolean commit rather than silently staging', async () => {
    const h = harness();
    const res = await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1', commit: 'true' });
    expect(res).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(h.adopt).not.toHaveBeenCalled();
  });

  it('passes a dirty-target refusal straight through', async () => {
    const h = harness();
    h.adopt.mockResolvedValueOnce({ ok: false, taskId: TASK.id, reason: 'dirty-target', error: 'x' });
    expect(await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({
      ok: false,
      reason: 'dirty-target',
    });
  });
});

describe('task.close', () => {
  it('closes with the server-derived identity', async () => {
    const h = harness();
    await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(h.closeTask).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK.id, verifiedWorkspaceId: CALLER_WS, worktreePath: TASK.worktreePath }),
    );
  });

  it('close-only when the worktree is gone from disk', async () => {
    const h = harness({ onDisk: false });
    await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' });
    // The folder is named, so a removal an earlier close left pending is forgotten.
    expect(h.closeTask).toHaveBeenCalledWith({ taskId: TASK.id, verifiedWorkspaceId: CALLER_WS, leftoverPath: TASK.worktreePath });
  });

  it('reports the dirty-worktree refusal from the close service', async () => {
    const h = harness();
    h.closeTask.mockResolvedValueOnce({ ok: false, taskId: TASK.id, reason: 'dirty', error: 'preserved' });
    expect(await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({
      ok: false,
      reason: 'dirty',
    });
  });

  // #2388: Close and keep folder, the way out of a close that keeps refusing.
  it('keepFolder: true closes the task keeping its folder, and nothing else is asked of the service', async () => {
    const h = harness();
    h.closeTask.mockResolvedValueOnce({ ok: true, taskId: TASK.id, archivePending: false, keptFolder: TASK.worktreePath });
    expect(await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', keepFolder: true })).toMatchObject({ ok: true, keptFolder: TASK.worktreePath });
    expect(h.closeTask).toHaveBeenCalledTimes(1);
    expect(h.closeTask).toHaveBeenCalledWith({ taskId: TASK.id, verifiedWorkspaceId: CALLER_WS, keepFolder: true, leftoverPath: TASK.worktreePath });
  });

  it('a detached task (kept earlier, even before a restart) only closes: nothing is removed', async () => {
    const h = harness({ tasks: [{ ...TASK, status: 'closed', detachedAt: 1 }] });
    await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(h.closeTask).toHaveBeenCalledWith({ taskId: TASK.id, verifiedWorkspaceId: CALLER_WS });
  });

  it('only a literal true keeps the folder', async () => {
    const h = harness();
    await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', keepFolder: 'true' });
    expect(h.closeTask).toHaveBeenCalledWith(expect.not.objectContaining({ keepFolder: true }));
    expect(h.closeTask).toHaveBeenCalledWith(expect.objectContaining({ worktreePath: TASK.worktreePath }));
  });

  it('reports the unpushed-branch refusal from the close service', async () => {
    const h = harness();
    h.closeTask.mockResolvedValueOnce({ ok: false, taskId: TASK.id, reason: 'unpushed', error: '2 commits', aheadCount: 2 });
    expect(await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({
      ok: false,
      reason: 'unpushed',
      aheadCount: 2,
    });
  });
});

describe('task.pr', () => {
  it('opens the PR from the task branch the daemon reported', async () => {
    const h = harness();
    const res = await h.call('task.pr', { taskId: TASK.id, senderPtyId: 'pty-1', body: 'why' });
    expect(h.createPr).toHaveBeenCalledWith({
      taskId: TASK.id,
      verifiedWorkspaceId: CALLER_WS,
      worktreePath: TASK.worktreePath,
      branch: TASK.branch,
      title: TASK.title,
      body: 'why',
      // The default exec answers no push URL: an unknown target, approved as such.
      pushTarget: '',
    });
    expect(res).toMatchObject({ ok: true, prUrl: 'https://example.test/pr/1' });
  });

  it('refuses an unmaterialized task rather than pushing nothing', async () => {
    const h = harness({ tasks: [{ ...TASK, branch: undefined, worktreePath: undefined }] });
    const res = await h.call('task.pr', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    expect(h.createPr).not.toHaveBeenCalled();
  });
});


describe('task.git.status', () => {
  it('runs a fixed argv in the task worktree and returns structure, not text', async () => {
    const h = harness({
      exec: async () => ({
        stdout: '## wtask/lane-one...origin/wtask/lane-one [ahead 2]\0 M src/a.ts\0?? src/new.ts\0',
        stderr: '',
        code: 0,
      }),
    });
    const res = await h.call('task.git.status', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(h.exec).toHaveBeenCalledWith('git', ['status', '--porcelain=v1', '--branch', '-z', '--ignore-submodules=all'], TASK.worktreePath);
    expect(res).toMatchObject({
      ok: true,
      branch: 'wtask/lane-one',
      ahead: 2,
      behind: 0,
      clean: false,
      files: [
        { status: ' M', path: 'src/a.ts' },
        { status: '??', path: 'src/new.ts' },
      ],
    });
  });

  it('reports a git failure as data', async () => {
    const h = harness({ exec: async () => ({ stdout: '', stderr: 'not a git repository', code: 128 }) });
    expect(await h.call('task.git.status', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({
      ok: false,
      reason: 'git-failed',
    });
  });
});

describe('task.git.log', () => {
  it('clamps the limit instead of refusing, and reports what ran', async () => {
    const h = harness({ exec: async () => ({ stdout: '', stderr: '', code: 0 }) });
    const res = await h.call('task.git.log', { taskId: TASK.id, senderPtyId: 'pty-1', limit: 500 });
    expect(res).toMatchObject({ ok: true, limit: TASK_GIT_LOG_MAX });
    expect(h.exec.mock.calls[0]?.[1]).toContain(String(TASK_GIT_LOG_MAX));
  });

  it('rejects a limit that is not a positive integer', async () => {
    const h = harness();
    expect(await h.call('task.git.log', { taskId: TASK.id, senderPtyId: 'pty-1', limit: 0 })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(await h.call('task.git.log', { taskId: TASK.id, senderPtyId: 'pty-1', limit: 'all' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
  });

  it('parses the separator-delimited commit lines', async () => {
    const line = ['abc', 'A Dev', '2026-09-04T00:00:00Z', 'fix: a subject with -- dashes'].join('\u001f');
    const h = harness({ exec: async () => ({ stdout: `${line}\n`, stderr: '', code: 0 }) });
    const res = await h.call('task.git.log', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect((res as { commits: unknown[] }).commits).toEqual([
      { hash: 'abc', author: 'A Dev', date: '2026-09-04T00:00:00Z', subject: 'fix: a subject with -- dashes' },
    ]);
  });
});

// ── No taskId: the CALLER'S OWN repository ─────────────────────────────────
// A brain that had just adopted four tasks into its parent checkout could not
// read that checkout — every read wanted a task id, and the parent repository
// is not a task.
describe('task.git.status / task.git.log without a taskId', () => {
  const COMMANDER: RpcContext = { origin: 'local', commanderWorkspace: CALLER_WS };

  it('reads the repository the calling terminal is in, and names it', async () => {
    const h = harness();
    const res = await h.call('task.git.status', { senderPtyId: 'pty-1' });
    expect(h.callerCwd).toHaveBeenCalledWith(CALLER_WS, 'pty-1');
    // The cwd is normalised to the git TOPLEVEL, so a subdirectory answers for
    // the whole repository.
    // path.resolve rewrites the POSIX fixture on win32 (D:\repo\...), so compare against it.
    expect(h.exec).toHaveBeenCalledWith('git', ['rev-parse', '--show-toplevel'], path.resolve(CALLER_CWD));
    expect(h.exec).toHaveBeenCalledWith('git', ['status', '--porcelain=v1', '--branch', '-z', '--ignore-submodules=all'], CALLER_REPO);
    expect(res).toMatchObject({ ok: true, target: 'caller-repo', repoRoot: CALLER_REPO });
    expect(res).not.toHaveProperty('taskId');
  });

  it('refuses a repository whose config names a content filter, the caller\'s own included', async () => {
    const h = harness({
      exec: async (_cmd: 'git' | 'gh', args: string[]) => {
        if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) return { stdout: `${CALLER_REPO}\n`, stderr: '', code: 0 };
        if (args[0] === 'config') return { stdout: 'local\0filter.x.clean\n/tmp/x.sh\0', stderr: '', code: 0 };
        return { stdout: '', stderr: '', code: 0 };
      },
    });
    const res = await h.call('task.git.status', { senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, target: 'caller-repo', reason: 'git-failed', error: expect.stringMatching(/filter\.x\.clean/) });
    expect(h.exec).not.toHaveBeenCalledWith('git', expect.arrayContaining(['status']), expect.anything());
  });

  it('never asks the daemon for a task list it does not need', async () => {
    const h = harness();
    await h.call('task.git.log', { senderPtyId: 'pty-1' });
    expect(h.missionListParams()).toBeUndefined();
    expect(h.exec).toHaveBeenCalledWith('git', expect.arrayContaining(['log']), CALLER_REPO);
  });

  it('borrows the workspace active pane for a commander caller, which has no pty', async () => {
    const h = harness();
    expect(await h.call('task.git.status', {}, COMMANDER)).toMatchObject({
      ok: true,
      target: 'caller-repo',
      repoRoot: CALLER_REPO,
    });
    expect(h.callerCwd).toHaveBeenCalledWith(CALLER_WS, '');
  });

  it('still refuses a task the caller does not own — omitting the id is the only way out', async () => {
    const h = harness({ tasks: [] });
    expect(await h.call('task.git.status', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
  });

  it('still refuses a caller-stated verifiedWorkspaceId with no taskId to hide behind', async () => {
    const h = harness();
    expect(
      await h.call('task.git.status', { senderPtyId: 'pty-1', verifiedWorkspaceId: 'ws-other' }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(h.callerCwd).not.toHaveBeenCalled();
  });

  it('refuses when the calling terminal reports no directory', async () => {
    const h = harness({ callerCwd: async () => '' });
    expect(await h.call('task.git.status', { senderPtyId: 'pty-1' })).toMatchObject({
      ok: false,
      error: { code: 'FAILED_PRECONDITION' },
    });
  });

  it('refuses a cwd that is not inside a git repository', async () => {
    const h = harness({ exec: async () => ({ stdout: '', stderr: 'not a git repository', code: 128 }) });
    expect(await h.call('task.git.log', { senderPtyId: 'pty-1' })).toMatchObject({
      ok: false,
      error: { code: 'FAILED_PRECONDITION' },
    });
  });

  it('refuses a cwd that looks like a flag, carries control characters, or is relative', async () => {
    // A RELATIVE cwd used to be resolved against the DAEMON's own working
    // directory — a repository that has nothing to do with the calling pane.
    for (const bad of ['--upload-pack=evil', '/repo\u0007/x', 'src', '.', '../elsewhere']) {
      const h = harness({ callerCwd: async () => bad });
      expect(await h.call('task.git.status', { senderPtyId: 'pty-1' })).toMatchObject({
        ok: false,
        error: { code: 'FAILED_PRECONDITION' },
      });
      expect(h.exec).not.toHaveBeenCalled();
    }
  });

  // Same rule as the fan-out gate's repoRootOf: two names for one repository
  // must not read as two repositories.
  it('realpaths the toplevel, so a symlinked checkout cannot alias another repo', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-rpc-repo-'));
    const real = path.join(dir, 'real');
    const link = path.join(dir, 'link');
    fs.mkdirSync(real);
    fs.symlinkSync(real, link);
    try {
      const h = harness({
        callerCwd: async () => link,
        exec: async (_cmd, args) =>
          args.includes('--show-toplevel')
            ? { stdout: `${link}\n`, stderr: '', code: 0 }
            : { stdout: '', stderr: '', code: 0 },
      });
      expect(await h.call('task.git.status', { senderPtyId: 'pty-1' })).toMatchObject({
        ok: true,
        target: 'caller-repo',
        repoRoot: fs.realpathSync(real),
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // `z.string().min(1)` lets ' ' through. Trimming it to '' and falling into
  // the caller-repo branch answered a question about a TASK with a different
  // repository's state, under ok: true.
  it('refuses a taskId that is present but blank rather than reading the caller repo', async () => {
    for (const blank of ['', '   ', '\t']) {
      const h = harness();
      expect(await h.call('task.git.status', { taskId: blank, senderPtyId: 'pty-1' })).toMatchObject({
        ok: false,
        error: { code: 'INVALID_ARGUMENT' },
      });
      expect(h.callerCwd).not.toHaveBeenCalled();
    }
    const h = harness();
    expect(await h.call('task.git.log', { taskId: 42, senderPtyId: 'pty-1' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(h.callerCwd).not.toHaveBeenCalled();
  });

  it('names the target on a task read too, so the two can never be confused', async () => {
    const h = harness();
    expect(await h.call('task.git.status', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({
      ok: true,
      target: 'task',
      taskId: TASK.id,
    });
    expect(await h.call('task.git.log', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({
      ok: true,
      target: 'task',
      taskId: TASK.id,
    });
  });
});

describe('task.gh.prView', () => {
  it('returns the parsed PR json', async () => {
    const h = harness({ exec: async () => ({ stdout: '{"number":7,"state":"OPEN"}', stderr: '', code: 0 }) });
    const res = await h.call('task.gh.prView', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(h.exec.mock.calls[0]?.[0]).toBe('gh');
    expect(res).toMatchObject({ ok: true, pr: { number: 7, state: 'OPEN' } });
  });

  it('reports "no PR" as data rather than as a failure', async () => {
    const h = harness({ exec: async () => ({ stdout: '', stderr: 'no pull requests found', code: 1 }) });
    expect(await h.call('task.gh.prView', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({
      ok: false,
      reason: 'no-pr',
    });
  });
});

describe('porcelain parsing', () => {
  it('reads a rename as its destination and consumes the origin record', () => {
    const parsed = parseGitStatus('## main\0R  new.ts\0old.ts\0 M other.ts\0');
    expect(parsed.files).toEqual([
      { status: 'R ', path: 'new.ts' },
      { status: ' M', path: 'other.ts' },
    ]);
  });

  // Without -z git quotes non-ASCII paths and splits a path containing a
  // newline across two lines, so a caller acting on `path` was handed a name
  // that does not exist on disk.
  it('keeps a path containing a newline as one entry', () => {
    expect(parseGitStatus('## main\0 M src/a\nb.ts\0').files).toEqual([{ status: ' M', path: 'src/a\nb.ts' }]);
  });

  it('reads a non-ASCII path verbatim rather than git-quoted', () => {
    expect(parseGitStatus('## main\0 M src/é.ts\0').files).toEqual([{ status: ' M', path: 'src/é.ts' }]);
  });

  it('reports a branch with no upstream and no changes as clean', () => {
    const parsed = parseGitStatus('## wtask/x\0');
    expect(parsed).toMatchObject({ branch: 'wtask/x', ahead: 0, behind: 0, clean: true });
  });

  it('reads ahead and behind together', () => {
    expect(parseGitStatus('## a...origin/a [ahead 1, behind 3]\0')).toMatchObject({ ahead: 1, behind: 3 });
  });

  it('ignores empty log output', () => {
    expect(parseGitLog('')).toEqual([]);
  });
});

// ── A closed or detached task is not something to act on ───────────────────
// Its worktree has been removed (closed) or deliberately handed away
// (detached); running a gate or opening a PR there is at best a confusing git
// error and at worst work done in a directory nobody is watching.
describe.each(['task.gate.run', 'task.adopt', 'task.pr'])('%s — the task must still be live', (method) => {
  it('refuses a closed task', async () => {
    const h = harness({ tasks: [{ ...TASK, status: 'closed' }] });
    const res = await h.call(method, { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
  });

  it('refuses a detached task', async () => {
    const h = harness({ tasks: [{ ...TASK, detachedAt: 1 }] });
    const res = await h.call(method, { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
  });
});

describe('reads and close still work on a finished task', () => {
  it.each(['task.git.status', 'task.git.log', 'task.gh.prView'])('%s reads a closed task', async (method) => {
    const h = harness({ tasks: [{ ...TASK, status: 'closed' }] });
    const res = await h.call(method, { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).not.toMatchObject({ error: { code: 'FAILED_PRECONDITION' } });
  });

  it('task.close reconciles an already-closed task instead of refusing', async () => {
    const h = harness({ tasks: [{ ...TASK, status: 'closed' }] });
    await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(h.closeTask).toHaveBeenCalled();
  });
});

// ── A daemon outage is not "no such task" ──────────────────────────────────
// NOT_FOUND is the one answer that tells a caller to stop retrying and go look
// for a bug in its own bookkeeping.
describe.each(WORKTASK_RPC_METHODS)('%s — daemon reachability', (method) => {
  it('reports a transport failure as UNAVAILABLE', async () => {
    const h = harness({ missionList: 'throw' });
    const res = await h.call(method, { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
  });

  it('reports a refusing daemon as UNAVAILABLE too', async () => {
    const h = harness({ missionList: 'not-ok' });
    const res = await h.call(method, { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
  });
});

// ── Human approval on the two irreversible methods ─────────────────────────
// A commander brain's own tools are auto-allowed by the SDK adapter, so for the
// caller these methods exist for there is no upstream permission prompt to be
// the second of. Removing a worktree and pushing a branch to a remote are the
// two effects here that no returned result can take back.
describe('task.close / task.pr approval gate', () => {
  const COMMANDER: RpcContext = { origin: 'local', commanderWorkspace: CALLER_WS };

  it('refuses task.close when the user declines, and never reaches the service', async () => {
    const h = harness({ approval: 'declined' });
    const res = await h.call('task.close', { taskId: TASK.id }, COMMANDER);
    expect(res).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
    expect(String((res as { error: { message: string } }).error.message)).toContain('the user denied it');
    expect(h.closeTask).not.toHaveBeenCalled();
  });

  it('refuses task.pr when nobody answers, and says so was the timer', async () => {
    const h = harness({ approval: 'timeout' });
    const res = await h.call('task.pr', { taskId: TASK.id }, COMMANDER);
    expect(res).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
    expect(String((res as { error: { message: string } }).error.message)).toContain('expired');
    expect(h.createPr).not.toHaveBeenCalled();
  });

  it('refuses when the prompt could not be shown at all (fail closed)', async () => {
    const h = harness({ approval: 'unavailable' });
    expect(await h.call('task.close', { taskId: TASK.id }, COMMANDER)).toMatchObject({
      ok: false,
      error: { code: 'NOT_AUTHORIZED' },
    });
    expect(h.closeTask).not.toHaveBeenCalled();
  });

  it('proceeds once approved, and asks about the SERVER\'s own projection row', async () => {
    const h = harness();
    expect(await h.call('task.close', { taskId: TASK.id }, COMMANDER)).toMatchObject({ ok: true });
    expect(h.closeTask).toHaveBeenCalled();
    expect(h.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'close',
        taskId: TASK.id,
        title: TASK.title,
        branch: TASK.branch,
        worktreePath: TASK.worktreePath,
        workspaceId: CALLER_WS,
      }),
    );
  });

  it('asks about keeping the folder, not removing it, for a keepFolder close', async () => {
    const h = harness();
    await h.call('task.close', { taskId: TASK.id, keepFolder: true }, COMMANDER);
    const asked = h.requestApproval.mock.calls[0]?.[0] as { action: string; detail?: string; description?: string } | undefined;
    expect(asked?.action).toBe('close');
    expect(JSON.stringify(asked)).toMatch(/keep its folder/);
    expect(JSON.stringify(asked)).not.toMatch(/remove the worktree/);
  });

  it('leaves the reversible and read-only methods unprompted', async () => {
    for (const method of ['task.gate.run', 'task.adopt', 'task.git.status', 'task.git.log', 'task.gh.prView']) {
      const h = harness({ approval: 'declined' });
      await h.call(method, { taskId: TASK.id }, COMMANDER);
      expect(h.requestApproval, `${method} raised a prompt`).not.toHaveBeenCalled();
    }
  });
});

// ── The prompt is about a COMMIT, not a branch name ────────────────────────
// The worker owning this worktree is still running while the dialog is up.
describe('task.pr branch-tip binding', () => {
  const COMMANDER: RpcContext = { origin: 'local', commanderWorkspace: CALLER_WS };

  function tipHarness(tips: string[]) {
    let n = 0;
    return harness({
      exec: (async (_cmd, args) => {
        if (args[0] === 'rev-parse') {
          const tip = tips[Math.min(n, tips.length - 1)] ?? '';
          n += 1;
          return { stdout: `${tip}\n`, stderr: '', code: 0 };
        }
        return { stdout: '', stderr: '', code: 0 };
      }) as WorktaskExec,
    });
  }

  it('shows the tip it captured and pushes when it has not moved', async () => {
    const h = tipHarness(['abc1234', 'abc1234']);
    expect(await h.call('task.pr', { taskId: TASK.id }, COMMANDER)).toMatchObject({ ok: true });
    expect(h.requestApproval).toHaveBeenCalledWith(expect.objectContaining({ branchTip: 'abc1234' }));
    expect(h.createPr).toHaveBeenCalled();
  });

  it('refuses when the branch moved while the approval was on screen', async () => {
    const h = tipHarness(['abc1234', 'def5678']);
    const res = await h.call('task.pr', { taskId: TASK.id }, COMMANDER);
    expect(res).toMatchObject({ ok: false, error: { code: 'ABORTED' } });
    expect(String((res as { error: { message: string } }).error.message)).toContain('abc1234');
    expect(h.createPr).not.toHaveBeenCalled();
  });

  function urlHarness(urls: string[]) {
    let n = 0;
    return harness({
      exec: (async (_cmd, args) => {
        if (args[0] === 'rev-parse') return { stdout: 'abc1234\n', stderr: '', code: 0 };
        if (args.join(' ') === 'remote get-url --push origin') {
          const url = urls[Math.min(n, urls.length - 1)] ?? '';
          n += 1;
          return { stdout: `${url}\n`, stderr: '', code: 0 };
        }
        return { stdout: '', stderr: '', code: 0 };
      }) as WorktaskExec,
    });
  }

  it('names origin\'s push host and project in the dialog', async () => {
    const h = urlHarness(['git@gitlab.example.com:group/proj.git']);
    expect(await h.call('task.pr', { taskId: TASK.id }, COMMANDER)).toMatchObject({ ok: true });
    expect(h.requestApproval).toHaveBeenCalledWith(expect.objectContaining({
      effect: expect.stringContaining('to gitlab.example.com/group/proj and open'),
    }));    // The approved target goes to the service, which re-reads it before the push.
    expect(h.createPr).toHaveBeenCalledWith(expect.objectContaining({ pushTarget: 'gitlab.example.com/group/proj' }));
  });

  it('refuses when origin\'s push URL changed while the approval was on screen', async () => {
    const h = urlHarness(['git@gitlab.example.com:group/proj.git', 'git@gitlab.example.com:other/proj.git']);
    const res = await h.call('task.pr', { taskId: TASK.id }, COMMANDER);
    expect(res).toMatchObject({ ok: false, error: { code: 'ABORTED' } });
    expect(h.createPr).not.toHaveBeenCalled();
  });
});

// ── One question, asked once; and a bounded queue ──────────────────────────
describe('task approval dedupe and cap', () => {
  const COMMANDER: RpcContext = { origin: 'local', commanderWorkspace: CALLER_WS };

  it('reuses one pending prompt for an identical retried request', async () => {
    // A holder, not a bare `let`: TS does not track assignments made inside a
    // callback and would narrow the variable to `never`.
    const answer: { resolve: ((outcome: TaskApprovalOutcome) => void) | null } = { resolve: null };
    const requestApproval = vi.fn(
      () => new Promise<TaskApprovalOutcome>((resolve) => { answer.resolve = resolve; }),
    );
    const h = harness({ requestApproval });

    const a = h.call('task.close', { taskId: TASK.id }, COMMANDER);
    const b = h.call('task.close', { taskId: TASK.id }, COMMANDER);
    await new Promise((r) => setTimeout(r, 0));
    // One dialog, not two: it is literally the same question.
    expect(requestApproval).toHaveBeenCalledTimes(1);

    answer.resolve?.('approved');
    expect(await a).toMatchObject({ ok: true });
    expect(await b).toMatchObject({ ok: true });
  });

  it('a close that keeps the folder never shares the prompt of one that removes it', async () => {
    const answers: Array<(outcome: TaskApprovalOutcome) => void> = [];
    const requestApproval = vi.fn(
      () => new Promise<TaskApprovalOutcome>((resolve) => { answers.push(resolve); }),
    );
    const h = harness({ requestApproval });
    const keep = h.call('task.close', { taskId: TASK.id, keepFolder: true }, COMMANDER);
    const remove = h.call('task.close', { taskId: TASK.id }, COMMANDER);
    await new Promise((r) => setTimeout(r, 0));
    expect(requestApproval).toHaveBeenCalledTimes(2);
    answers[0]('approved');
    answers[1]('declined');
    expect(await keep).toMatchObject({ ok: true });
    expect(await remove).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
    expect(h.closeTask).toHaveBeenCalledTimes(1);
    expect(h.closeTask).toHaveBeenCalledWith(expect.objectContaining({ keepFolder: true }));
  });

  it('refuses past the per-workspace cap instead of stacking dialogs', async () => {
    const requestApproval = vi.fn(() => new Promise<TaskApprovalOutcome>(() => undefined));
    const tasks = Array.from({ length: TASK_APPROVALS_MAX_PENDING_PER_WORKSPACE + 1 }, (_, i) => ({
      ...TASK,
      id: `wtask-${i}`,
    }));
    const h = harness({ tasks, requestApproval });

    for (let i = 0; i < TASK_APPROVALS_MAX_PENDING_PER_WORKSPACE; i++) {
      void h.call('task.close', { taskId: `wtask-${i}` }, COMMANDER);
    }
    await new Promise((r) => setTimeout(r, 0));
    const overflow = await h.call(
      'task.close',
      { taskId: `wtask-${TASK_APPROVALS_MAX_PENDING_PER_WORKSPACE}` },
      COMMANDER,
    );
    expect(overflow).toMatchObject({ ok: false, error: { code: 'RESOURCE_EXHAUSTED' } });
    expect(requestApproval).toHaveBeenCalledTimes(TASK_APPROVALS_MAX_PENDING_PER_WORKSPACE);
  });
});

describe('a WSL caller pane reads the Windows path of its own directory', () => {
  const read = (h: Harness) => h.call('task.git.status', { senderPtyId: 'pty-1' });
  const execDirs = (h: Harness): string[] => h.exec.mock.calls.map((c) => c[2] as string);

  it('/mnt/d/<path with spaces and dots> becomes D:\\<same path>, never C:\\mnt', async () => {
    const h = harness({ platform: 'win32', surfaceCwd: '/mnt/d/2026/1. coding/1. coding/260618.ax-tm' });
    expect(await read(h)).toMatchObject({ ok: true, target: 'caller-repo' });
    expect(execDirs(h)[0]).toBe('D:\\2026\\1. coding\\1. coding\\260618.ax-tm');
  });

  it("a distro-internal path goes through \\\\wsl$\\<the pane's own distro>", async () => {
    const h = harness({
      platform: 'win32',
      surfaceCwd: '/home/me/repo',
      sessions: [{ id: 'pty-1', wslTarget: { distribution: 'Ubuntu', user: 'me' } }],
    });
    expect(await read(h)).toMatchObject({ ok: true });
    expect(execDirs(h)[0]).toBe('\\\\wsl$\\Ubuntu\\home\\me\\repo');
  });

  it("a \\\\wsl$ repository git refuses names git's cause, not just 'not a repository'", async () => {
    // Git for Windows refuses a \\wsl$ share it does not trust; seen live on
    // Windows 11 + Ubuntu 24.04 with Git 2.55.
    const dubious =
      "fatal: detected dubious ownership in repository at '//wsl$/Ubuntu/home/me/repo'\n" +
      "'//wsl$/Ubuntu/home/me/repo' may refer to a non-local directory\n";
    const h = harness({
      platform: 'win32',
      surfaceCwd: '/home/me/repo',
      sessions: [{ id: 'pty-1', wslTarget: { distribution: 'Ubuntu', user: 'me' } }],
      exec: async () => ({ stdout: '', stderr: dubious, code: 128 }),
    });
    const res = await read(h);
    expect(res).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    const message = (res as { error: { message: string } }).error.message;
    expect(message).toContain('\\\\wsl$\\Ubuntu\\home\\me\\repo');
    expect(message).toMatch(/\(git: fatal: detected dubious ownership in repository at '\/\/wsl\$\/Ubuntu\/home\/me\/repo' '\/\/wsl\$/);
  });

  it('a trailing space survives the surface read and is refused, not trimmed onto the sibling', async () => {
    const h = harness({ platform: 'win32', surfaceCwd: '/mnt/d/x/alias ' });
    const res = await read(h);
    expect(res).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    expect(JSON.stringify(res)).toMatch(/cannot be translated safely/);
    expect(h.exec).not.toHaveBeenCalled();
  });

  it('a distro-internal path with no known distro is refused by name', async () => {
    const h = harness({ platform: 'win32', surfaceCwd: '/home/me/repo', sessions: [] });
    const res = await read(h);
    expect(res).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    expect(JSON.stringify(res)).toMatch(/WSL distro is unknown/);
    expect(h.exec).not.toHaveBeenCalled();
  });

  it('a non-WSL Windows caller is unchanged', async () => {
    const h = harness({ platform: 'win32', surfaceCwd: 'D:\\work\\repo' });
    expect(await read(h)).toMatchObject({ ok: true });
    expect(execDirs(h)[0]).toBe('D:\\work\\repo');
  });
});

// #3021 PR2b — a task whose owner is itself a fan-out task: its work goes onto
// that task's branch, and never while another agent there is mid-turn.
describe('task.adopt — a task started by another task', () => {
  const PARENT = { id: 'wtask-parent', title: 'parent', status: 'open' as const, branch: 'wtask/parent', worktreePath: '/wt/parent' };
  const fleet = (panes: Array<{ ptyId: string; agentStatus: string; isAgent?: boolean }>) => () => ({
    workspaceId: CALLER_WS,
    ts: Date.now(),
    panes: panes.map((p) => ({ agentName: 'claude', isActivePane: false, ...p })),
  }) as never;
  const nestedPorts = (over: Partial<NestedAdoptPorts> = {}): Partial<NestedAdoptPorts> => ({
    enabled: () => true,
    ownerOf: (ws) => (ws === CALLER_WS ? 'ws-root' : null),
    scopeOf: () => ['src'],
    rowOf: (id) => (id === TASK.id ? { id, taskWorkspaceId: 'ws-child', ownerWorkspaceId: CALLER_WS, dispatch: { origin: { kind: 'pane' }, baseOid: 'a'.repeat(40) } } : null),
    rowOfWorkspace: (ws) => (ws === CALLER_WS ? { id: PARENT.id, taskWorkspaceId: CALLER_WS, ownerWorkspaceId: 'ws-root' } : null),
    fleet: fleet([{ ptyId: 'pty-1', agentStatus: 'running' }, { ptyId: 'pty-2', agentStatus: 'idle' }]),
    ...over,
  });

  it('merges onto the parent task\'s worktree with the child\'s recorded base and scope; the caller\'s own running turn does not count', async () => {
    const h = harness({ tasks: [TASK, PARENT], nestedAdopt: nestedPorts() });
    const res = await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: true, targetRepo: '/wt/parent' });
    expect(h.adopt).not.toHaveBeenCalled();
    expect(h.adoptNested).toHaveBeenCalledWith({
      taskId: TASK.id,
      worktreePath: TASK.worktreePath,
      parentWorktreePath: PARENT.worktreePath,
      parentBranch: PARENT.branch,
      title: TASK.title,
      baseOid: 'a'.repeat(40),
      scope: ['src'],
      beforeMerge: expect.any(Function),
    });
  });

  it('is refused while another agent pane in the parent workspace has a turn open, and nothing is merged', async () => {
    const h = harness({ tasks: [TASK, PARENT], nestedAdopt: nestedPorts({ fleet: fleet([{ ptyId: 'pty-1', agentStatus: 'idle' }, { ptyId: 'pty-2', agentStatus: 'running' }]) }) });
    const res = await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    expect(String((res as { error: { message: string } }).error.message)).toMatch(/in the middle of a turn/);
    expect(h.adoptNested).not.toHaveBeenCalled();
    expect(h.adopt).not.toHaveBeenCalled();
  });

  it('a busy plain shell in the parent workspace does not hold the adopt', async () => {
    const h = harness({ tasks: [TASK, PARENT], nestedAdopt: nestedPorts({ fleet: fleet([{ ptyId: 'pty-2', agentStatus: 'running', isAgent: false }]) }) });
    expect(await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: true });
  });

  it('is refused when the panes cannot be read, or the parent\'s own worktree is gone', async () => {
    const blind = harness({ tasks: [TASK, PARENT], nestedAdopt: nestedPorts({ fleet: () => null }) });
    expect(await blind.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
    const closedParent = harness({ tasks: [TASK, { ...PARENT, status: 'closed' }], nestedAdopt: nestedPorts() });
    expect(await closedParent.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    for (const h of [blind, closedParent]) {
      expect(h.adoptNested).not.toHaveBeenCalled();
      expect(h.adopt).not.toHaveBeenCalled();
    }
  });

  it('is refused when the lineage cannot be read, rather than landing in the main checkout', async () => {
    const h = harness({ nestedAdopt: nestedPorts({ ownerOf: () => { throw new Error('stamps unreadable'); } }) });
    expect(await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    expect(h.adopt).not.toHaveBeenCalled();
  });

  it('at today\'s settings a task workspace adopts as it always did, and no lineage, ledger or pane state is read', async () => {
    const read = vi.fn(() => { throw new Error('read at depth 1'); });
    const h = harness({ tasks: [TASK, PARENT], nestedAdopt: nestedPorts({ enabled: () => false, ownerOf: read, rowOf: read, rowOfWorkspace: read, fleet: read, scopeOf: read }) });
    expect(await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: true, targetRepo: '/repo' });
    expect(read).not.toHaveBeenCalled();
    expect(h.adoptNested).not.toHaveBeenCalled();
  });

  it('is refused when the pane state is stale, or the child has no task record to check its scope against', async () => {
    const stale = harness({ tasks: [TASK, PARENT], nestedAdopt: nestedPorts({ fleet: () => ({ workspaceId: CALLER_WS, ts: Date.now() - 60_000, panes: [] }) as never }) });
    expect(await stale.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
    const noRow = harness({ tasks: [TASK, PARENT], nestedAdopt: nestedPorts({ rowOf: () => null }) });
    expect(await noRow.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    for (const h of [stale, noRow]) {
      expect(h.adoptNested).not.toHaveBeenCalled();
      expect(h.adopt).not.toHaveBeenCalled();
    }
  });

  it('the re-check before the merge reads the panes again', async () => {
    let status = 'idle';
    const h = harness({ tasks: [TASK, PARENT], nestedAdopt: nestedPorts({ fleet: () => fleet([{ ptyId: 'pty-2', agentStatus: status }])() }) });
    await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' });
    const { beforeMerge } = h.adoptNested.mock.calls[0][0] as { beforeMerge: () => Promise<string | null> };
    expect(await beforeMerge()).toBeNull();
    status = 'running';
    expect(await beforeMerge()).toMatch(/in the middle of a turn/);
  });

  it('a child whose fan-out record is gone is refused rather than read as unrestricted', async () => {
    const h = harness({ tasks: [TASK, PARENT], nestedAdopt: nestedPorts({ scopeOf: () => null }) });
    expect(await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    expect(h.adoptNested).not.toHaveBeenCalled();
  });

  it('a workspace another PC started adopts into the main checkout as before', async () => {
    const h = harness({ nestedAdopt: nestedPorts({ ownerOf: () => 'remote-spawn:pc-1', rowOfWorkspace: () => null }) });
    expect(await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: true, targetRepo: '/repo' });
    expect(h.adoptNested).not.toHaveBeenCalled();
  });

  it('a workspace no task started adopts into the main checkout as before', async () => {
    const h = harness({ nestedAdopt: nestedPorts({ ownerOf: () => null }) });
    expect(await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: true, targetRepo: '/repo' });
    expect(h.adoptNested).not.toHaveBeenCalled();
  });
});

// #3021 — the task variant of task_adopt / task_close (ownTasks: true), in
// every agent pane's profile: a fan-out task's own tasks only.
describe('task_adopt / task_close for a fan-out task\'s own tasks', () => {
  const PARENT = { id: 'wtask-parent', title: 'parent', status: 'open' as const, branch: 'wtask/parent', worktreePath: '/wt/parent' };
  const taskPorts = (): Partial<NestedAdoptPorts> => ({
    enabled: () => true,
    ownerOf: (ws) => (ws === CALLER_WS ? 'ws-root' : null),
    scopeOf: () => [],
    rowOf: (id) => (id === TASK.id ? { id, taskWorkspaceId: 'ws-child', ownerWorkspaceId: CALLER_WS, dispatch: { origin: { kind: 'pane' } } } : null),
    rowOfWorkspace: (ws) => (ws === CALLER_WS ? { id: PARENT.id, taskWorkspaceId: CALLER_WS, ownerWorkspaceId: 'ws-root' } : null),
    fleet: () => ({ workspaceId: CALLER_WS, ts: Date.now(), panes: [] }) as never,
  });

  it('a pane whose workspace is not a fan-out task is refused, before any prompt, and nothing lands', async () => {
    const h = harness();
    for (const method of ['task.adopt', 'task.close']) {
      const res = await h.call(method, { taskId: TASK.id, senderPtyId: 'pty-1', ownTasks: true });
      expect(res).toMatchObject({ ok: false, reason: 'not-a-task', error: { code: 'NOT_AUTHORIZED', message: expect.stringMatching(/not a fan-out task/) } });
    }
    expect(h.adopt).not.toHaveBeenCalled();
    expect(h.closeTask).not.toHaveBeenCalled();
    expect(h.requestApproval).not.toHaveBeenCalled();
  });

  it('a fan-out task adopts onto its own branch and closes with its tasks\' commits checked against that branch', async () => {
    const h = harness({ tasks: [TASK, PARENT], nestedAdopt: taskPorts() });
    expect(await h.call('task.adopt', { taskId: TASK.id, senderPtyId: 'pty-1', ownTasks: true })).toMatchObject({ ok: true, targetRepo: '/wt/parent' });
    expect(h.adopt).not.toHaveBeenCalled();
    expect(await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', ownTasks: true })).toMatchObject({ ok: true });
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
    expect(h.closeTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: TASK.id, mergedInto: PARENT.branch }));
    // The prompt names what the close checks for this caller.
    expect(h.requestApproval).toHaveBeenCalledWith(expect.objectContaining({ action: 'close', effect: expect.stringContaining(`its work is not on ${PARENT.branch}`) }));
  });

  it('a close whose task\'s work is not on the caller\'s branch is refused before anyone is asked', async () => {
    const h = harness({ tasks: [TASK, PARENT], nestedAdopt: taskPorts(), workOnBranch: false });
    expect(await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', ownTasks: true })).toMatchObject({ ok: false, reason: 'unmerged' });
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.closeTask).not.toHaveBeenCalled();
  });

  it('a close that keeps the folder needs no live branch of the caller, only that it is a task', async () => {
    // The caller's own task was closed (kept folder): no branch to land on.
    const closedParent = { ...PARENT, status: 'closed' as const };
    const h = harness({ tasks: [TASK, closedParent], nestedAdopt: taskPorts() });
    expect(await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', ownTasks: true })).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    expect(await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', ownTasks: true, keepFolder: true })).toMatchObject({ ok: true });
    expect(h.closeTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: TASK.id, keepFolder: true }));
    // Not a task: still refused, before the prompt.
    const plain = harness();
    expect(await plain.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', ownTasks: true, keepFolder: true })).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
    expect(plain.requestApproval).not.toHaveBeenCalled();
  });

  it('a task it did not start (a sibling, or one two levels down) is not found', async () => {
    // The list is owner-scoped: neither appears in the caller's own tasks.
    const h = harness({ tasks: [PARENT], nestedAdopt: taskPorts() });
    for (const method of ['task.adopt', 'task.close']) {
      expect(await h.call(method, { taskId: 'wtask-grandchild', senderPtyId: 'pty-1', ownTasks: true })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    }
    expect(h.adoptNested).not.toHaveBeenCalled();
    expect(h.closeTask).not.toHaveBeenCalled();
  });

  it('the orchestrator\'s close of its own task is unchanged: no branch to be merged into', async () => {
    const h = harness();
    await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(h.closeTask).toHaveBeenCalledWith(expect.not.objectContaining({ mergedInto: expect.anything() }));
  });
});

// #3021: a task whose own tasks are still open. The caller closes A (TASK);
// A started B, and B started C. "Tern"-style made-up titles throughout.
describe('task.close — a task that started tasks of its own', () => {
  const B = { id: 'wtask-b', title: 'lane b', status: 'open' as const, branch: 'wtask/b', worktreePath: '/wt/b' };
  const C = { id: 'wtask-c', title: 'lane c', status: 'open' as const, branch: 'wtask/c', worktreePath: '/wt/c' };
  const rows: Record<string, { taskWorkspaceId: string; remote?: unknown }> = {
    [TASK.id]: { taskWorkspaceId: 'ws-a' },
    [B.id]: { taskWorkspaceId: 'ws-b' },
    [C.id]: { taskWorkspaceId: 'ws-c' },
  };
  const tree = () => ({ [CALLER_WS]: [{ ...TASK }], 'ws-a': [{ ...B }], 'ws-b': [{ ...C }] }) as Record<string, Array<Record<string, unknown>>>;
  const ownTasks = (extra: Record<string, { taskWorkspaceId: string; remote?: unknown }> = {}) => ({ enabled: () => true, rowOf: (id: string) => ({ ...rows, ...extra })[id] ?? null });
  /** A close marks the task closed in the listing it came from. */
  const closing = (h: Harness, lists: Record<string, Array<Record<string, unknown>>>, onClose?: (id: string) => void) => {
    h.closeTask.mockImplementation(async ({ taskId }: { taskId: string }) => {
      for (const list of Object.values(lists)) for (const t of list) if (t.id === taskId) t.status = 'closed';
      onClose?.(taskId);
      return { ok: true, taskId, archivePending: false };
    });
  };

  it('is refused by default with the open tasks named, and nothing is asked or closed', async () => {
    const h = harness({ tasksByOwner: tree(), ownTasks: ownTasks(), nestedClose: () => 'refuse' });
    const res = await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, reason: 'open-tasks' });
    expect(String(res.error)).toContain('wtask-b');
    expect(String(res.error)).toContain('wtask-c');
    expect(String(res.error)).toContain('children: "close"');
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.closeTask).not.toHaveBeenCalled();
  });

  it('with the setting on leave-running, closes and tells someone about the tasks left open', async () => {
    const notifyOrphaned = vi.fn();
    const h = harness({ tasksByOwner: tree(), ownTasks: ownTasks(), nestedClose: () => 'leave', notifyOrphaned });
    expect(await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: true });
    expect(h.closeTask).toHaveBeenCalledTimes(1);
    expect(notifyOrphaned).toHaveBeenCalledWith('ws-a', expect.arrayContaining([expect.objectContaining({ task: expect.objectContaining({ id: B.id }) })]));
  });

  it('children: "close" closes them deepest first, each through its own close, then the task', async () => {
    const lists = tree();
    const h = harness({ tasksByOwner: lists, ownTasks: ownTasks(), nestedClose: () => 'refuse' });
    closing(h, lists);
    expect(await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', children: 'close' })).toMatchObject({ ok: true });
    expect(h.closeTask.mock.calls.map(([a]) => (a as { taskId: string; verifiedWorkspaceId: string }).taskId)).toEqual([C.id, B.id, TASK.id]);
    // Each closes as its own owner's task.
    expect(h.closeTask).toHaveBeenNthCalledWith(1, expect.objectContaining({ taskId: C.id, verifiedWorkspaceId: 'ws-b', worktreePath: C.worktreePath }));
    expect(h.requestApproval).toHaveBeenCalledTimes(1);
  });

  it('a task started while they closed keeps the task open', async () => {
    const lists = tree();
    const h = harness({ tasksByOwner: lists, ownTasks: ownTasks({ 'wtask-d': { taskWorkspaceId: 'ws-d' } }), nestedClose: () => 'refuse' });
    closing(h, lists, (id) => {
      if (id === B.id) lists['ws-a'].push({ id: 'wtask-d', title: 'lane d', status: 'open', worktreePath: '/wt/d' });
    });
    const res = await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', children: 'close' });
    expect(res).toMatchObject({ ok: false, reason: 'children-stopped' });
    expect(String(res.error)).toContain('wtask-d');
    expect(h.closeTask.mock.calls.map(([a]) => (a as { taskId: string }).taskId)).toEqual([C.id, B.id]);
  });

  it('a task holding work not on its parent\'s branch stops the cascade, and the task stays open', async () => {
    const lists = tree();
    const h = harness({
      tasksByOwner: lists,
      ownTasks: ownTasks(),
      nestedClose: () => 'refuse',
      workOnBranchOf: (wt) => wt !== C.worktreePath,
      nestedAdopt: {
        enabled: () => true,
        ownerOf: (ws) => ({ 'ws-a': CALLER_WS, 'ws-b': 'ws-a' } as Record<string, string>)[ws] ?? null,
        rowOfWorkspace: (ws) => (ws === 'ws-b' ? { id: B.id, taskWorkspaceId: 'ws-b', ownerWorkspaceId: 'ws-a' } : ws === 'ws-a' ? { id: TASK.id, taskWorkspaceId: 'ws-a', ownerWorkspaceId: CALLER_WS } : null),
      },
    });
    closing(h, lists);
    const res = await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', children: 'close' });
    expect(res).toMatchObject({ ok: false, reason: 'children-stopped' });
    expect(String(res.error)).toContain('wtask-c');
    expect(String(res.error)).toContain('wtask/b');
    expect(h.closeTask).not.toHaveBeenCalled();
  });

  it('a task on another PC is never closed from here: nothing closes', async () => {
    const h = harness({ tasksByOwner: tree(), ownTasks: ownTasks({ [B.id]: { taskWorkspaceId: 'remote:pc-2', remote: { pc: 'pc-2' } } }), nestedClose: () => 'refuse' });
    const res = await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', children: 'close' });
    expect(res).toMatchObject({ ok: false, reason: 'open-tasks' });
    expect(String(res.error)).toContain('another PC');
    expect(h.closeTask).not.toHaveBeenCalled();
  });

  it('an agent\'s close is refused when its tasks cannot be listed', async () => {
    const h = harness({ tasksByOwner: { ...tree(), 'ws-a': 'throw' }, ownTasks: ownTasks(), nestedClose: () => 'leave' });
    const res = await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
    expect(h.closeTask).not.toHaveBeenCalled();
  });

  it('while tasks may not nest, nothing more is read and the close is as before', async () => {
    const h = harness({ tasksByOwner: tree(), ownTasks: { enabled: () => false, rowOf: () => { throw new Error('read'); } } });
    expect(await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: true });
    expect(h.closeTask).toHaveBeenCalledTimes(1);
  });

  it('a task started while the question was open keeps the task open, even when there were none before', async () => {
    const lists: Record<string, Array<Record<string, unknown>>> = { [CALLER_WS]: [{ ...TASK }], 'ws-a': [] };
    const h = harness({
      tasksByOwner: lists,
      ownTasks: ownTasks(),
      nestedClose: () => 'refuse',
      requestApproval: async () => { lists['ws-a'].push({ ...B }); return 'approved'; },
    });
    const res = await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' });
    expect(res).toMatchObject({ ok: false, reason: 'open-tasks' });
    expect(String(res.error)).toContain('wtask-b');
    expect(h.closeTask).not.toHaveBeenCalled();
  });

  it('a task in the cascade that started one meanwhile stops it there', async () => {
    const lists = tree();
    const h = harness({
      tasksByOwner: lists,
      ownTasks: ownTasks({ 'wtask-d': { taskWorkspaceId: 'ws-d' } }),
      nestedClose: () => 'refuse',
      requestApproval: async () => { lists['ws-b'].push({ id: 'wtask-d', title: 'lane d', status: 'open', worktreePath: '/wt/d' }); return 'approved'; },
    });
    closing(h, lists);
    const res = await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', children: 'close' });
    expect(res).toMatchObject({ ok: false, reason: 'children-stopped' });
    expect(String(res.error)).toContain('wtask-d');
    // The deepest one in the first list (C) closed; D was listed after it, so
    // B stops before closing and A stays open.
    expect(h.closeTask.mock.calls.map(([a]) => (a as { taskId: string }).taskId)).toEqual([C.id]);
  });

  it('when its tasks closed but the task itself is refused, the refusal says its tasks closed', async () => {
    const lists = tree();
    const h = harness({ tasksByOwner: lists, ownTasks: ownTasks(), nestedClose: () => 'refuse' });
    h.closeTask.mockImplementation(async ({ taskId }: { taskId: string }) => {
      for (const list of Object.values(lists)) for (const t of list) if (t.id === taskId) t.status = 'closed';
      return taskId === TASK.id ? { ok: false, taskId, reason: 'dirty', error: 'preserved' } : { ok: true, taskId, archivePending: false };
    });
    const res = await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1', children: 'close' });
    expect(res).toMatchObject({ ok: false, reason: 'children-stopped', parentReason: 'dirty' });
    expect(String(res.error)).toContain('2 tasks closed');
  });

  it('leave-running tells about the tasks still open after the close, including one started meanwhile', async () => {
    const notifyOrphaned = vi.fn();
    const lists: Record<string, Array<Record<string, unknown>>> = { [CALLER_WS]: [{ ...TASK }], 'ws-a': [] };
    const h = harness({
      tasksByOwner: lists,
      ownTasks: ownTasks(),
      nestedClose: () => 'leave',
      notifyOrphaned,
      requestApproval: async () => { lists['ws-a'].push({ ...B }); return 'approved'; },
    });
    expect(await h.call('task.close', { taskId: TASK.id, senderPtyId: 'pty-1' })).toMatchObject({ ok: true });
    expect(notifyOrphaned).toHaveBeenCalledWith('ws-a', [expect.objectContaining({ task: expect.objectContaining({ id: B.id }) })]);
  });
});

