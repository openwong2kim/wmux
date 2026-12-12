// #3021 stage 4b — the diff panel of a task that another fan-out task started
// reads against, and commits picked hunks onto, that parent task's branch in
// its worktree, with the agent adopt's refusals. Real git, temp repositories.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const captured = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      captured.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => captured.delete(channel)),
  },
}));

import { registerDiffHandlers, setDiffNestedDepsForTests } from '../diff.handler';
import { metaDirForWorktree } from '../../../worktask/TaskWorktreeManager';
import { IPC } from '../../../../shared/constants';
import type { DiffApplyRequest, DiffApplyResult, DiffReadResult } from '../../../../shared/diffParse';
import type { NestedParentPorts } from '../../../worktask/nestedParent';

vi.setConfig({ testTimeout: 30_000 });

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir: string, rel: string, text: string): void => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};

let base: string;
let repo: string;
let parent: string;
let child: string;
let parentHead: string;
let mainHead: string;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wmux-diff-nested-')));
  repo = join(base, 'repo');
  parent = join(base, 'wt', 'parent');
  child = join(base, 'wt', 'child');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@example.invalid');
  write(repo, 'src/a.ts', 'one\ntwo\nthree\n');
  write(repo, 'lib/l.ts', 'l\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  mainHead = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-q', '-b', 'wtask/parent', parent);
  write(parent, 'src/p.ts', 'parent work\n');
  git(parent, 'add', '.');
  git(parent, 'commit', '-qm', 'P');
  parentHead = git(parent, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-q', '-b', 'wtask/child', child, parentHead);
  mkdirSync(metaDirForWorktree(child), { recursive: true });
  writeFileSync(join(metaDirForWorktree(child), 'task.json'), JSON.stringify({ taskId: 'wtask-c', title: 'child work', createdAt: 1, baseOid: parentHead }));
  captured.clear();
  registerDiffHandlers();
  setDiffNestedDepsForTests(deps());
});
afterEach(() => {
  setDiffNestedDepsForTests(null);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function ports(over: Partial<NestedParentPorts> = {}): NestedParentPorts {
  return {
    enabled: () => true,
    ownerOf: (ws) => (ws === 'ws-parent' ? 'ws-root' : null),
    scopeOf: () => ['src'],
    rowOf: (id) => (id === 'wtask-c' ? { id, taskWorkspaceId: 'ws-child', ownerWorkspaceId: 'ws-parent', dispatch: { origin: { kind: 'pane' } } } : null),
    rowOfWorkspace: (ws) => (ws === 'ws-parent' ? { id: 'wtask-p', taskWorkspaceId: 'ws-parent', ownerWorkspaceId: 'ws-root' } : null),
    fleet: () => ({ workspaceId: 'ws-parent', ts: Date.now(), panes: [] }),
    ...over,
  };
}
function deps(over: Partial<NestedParentPorts> = {}, listed: 'ok' | 'down' = 'ok') {
  return {
    ports: ports(over),
    listTasks: async () => (listed === 'ok'
      ? { tasks: [{ id: 'wtask-p', title: 'parent work', status: 'open' as const, branch: 'wtask/parent', worktreePath: parent }] }
      : { code: 'UNAVAILABLE', message: 'the daemon could not be reached' }),
  };
}

const read = async (): Promise<DiffReadResult | { ok: false; error: string }> =>
  (await captured.get(IPC.DIFF_READ)!({}, child, '', 'task')) as DiffReadResult | { ok: false; error: string };
async function applyAll(taskId = 'wtask-c'): Promise<DiffApplyResult> {
  const r = await read();
  if (!r.ok) throw new Error(`read failed: ${(r as { error: string }).error}`);
  const req: DiffApplyRequest = {
    taskId,
    snapshot: r.snapshot,
    selections: r.files.filter((f) => f.hunkSelectable).map((f) => ({ path: f.path, hunkIndices: f.hunks.map((_h, i) => i), digest: f.digest })),
  };
  return (await captured.get(IPC.DIFF_APPLY_HUNKS)!({}, req, child)) as DiffApplyResult;
}

describe('diff panel of a task another task started (#3021)', () => {
  it('reads against the parent task\'s worktree: only the child\'s own changes, and names the parent', async () => {
    write(child, 'src/a.ts', 'one\nTWO\nthree\n');
    const r = await read();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(realpathSync.native(r.snapshot.targetRepoPath)).toBe(realpathSync.native(parent));
    expect(r.snapshot.nestedParent).toEqual({ title: 'parent work', branch: 'wtask/parent' });
    expect(r.files.map((f) => f.path)).toEqual(['src/a.ts']);
  });

  it('commits the picked hunks onto the parent task\'s branch; the main checkout and the child are untouched', async () => {
    write(child, 'src/a.ts', 'one\nTWO\nthree\n');
    const res = await applyAll();
    expect(res).toMatchObject({ ok: true, appliedFiles: ['src/a.ts'], committedOnto: { title: 'parent work', branch: 'wtask/parent' } });
    expect(git(parent, 'log', '-1', '--format=%s')).toBe('apply: picked changes from child work (wtask-c)');
    expect(git(parent, 'rev-parse', 'HEAD~1')).toBe(parentHead);
    expect(git(parent, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(parent, 'src/a.ts'), 'utf8')).toBe('one\nTWO\nthree\n');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(mainHead);
    expect(readFileSync(join(repo, 'src/a.ts'), 'utf8')).toBe('one\ntwo\nthree\n');
    expect(git(child, 'status', '--porcelain')).toBe('M src/a.ts');
  });

  it('a request without a task id still lands on the parent, never in the main checkout', async () => {
    write(child, 'src/a.ts', 'one\nTWO\nthree\n');
    expect(await applyAll('')).toMatchObject({ ok: true });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(mainHead);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('refuses a change outside the task\'s scope, a dirty or switched parent, a busy agent there, and a secret', async () => {
    write(child, 'lib/l.ts', 'outside\n');
    expect(await applyAll()).toMatchObject({ ok: false, code: 'scope' });
    rmSync(join(child, 'lib/l.ts'));
    git(child, 'checkout', '--', 'lib/l.ts');

    write(child, 'src/a.ts', 'one\nTWO\nthree\n');
    write(parent, 'src/p.ts', 'parent edits in progress\n');
    expect(await applyAll()).toMatchObject({ ok: false, code: 'dirty' });
    git(parent, 'checkout', '--', 'src/p.ts');

    setDiffNestedDepsForTests(deps({ fleet: () => ({ workspaceId: 'ws-parent', ts: Date.now(), panes: [{ ptyId: 'pty-9', agentName: 'Claude Code', agentStatus: 'running', isActivePane: true, isAgent: true }] }) }));
    const busy = await applyAll();
    expect(busy).toMatchObject({ ok: false });
    if (!busy.ok) expect(busy.error).toMatch(/middle of a turn/);
    setDiffNestedDepsForTests(deps());

    write(child, 'src/.env', 'API_KEY=sk-live-0123456789abcdef0123456789abcdef\n');
    expect(await applyAll()).toMatchObject({ ok: false, code: 'secret' });
    rmSync(join(child, 'src/.env'));

    git(parent, 'checkout', '-q', '-b', 'side');
    const off = await applyAll();
    expect(off).toMatchObject({ ok: false });
    if (!off.ok) expect(off.error).toMatch(/not on its task branch/);
    git(parent, 'checkout', '-q', 'wtask/parent');
    // Nothing above landed anywhere.
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(parentHead);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(mainHead);
  });

  it('refuses, and never falls back to the main checkout, when the daemon cannot list the parent', async () => {
    setDiffNestedDepsForTests(deps({}, 'down'));
    write(child, 'src/a.ts', 'one\nTWO\nthree\n');
    const r = await read();
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r as { error: string }).error).toMatch(/daemon could not be reached/);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('a commit that cannot land takes the applied hunks back out, a new file included', async () => {
    write(child, 'src/a.ts', 'one\nTWO\nthree\n');
    write(child, 'src/new.ts', 'brand new\n');
    // Hold the branch ref's lock so the branch cannot be moved.
    const common = git(parent, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const lock = join(common, 'refs', 'heads', 'wtask', 'parent.lock');
    writeFileSync(lock, '');
    const res = await applyAll();
    rmSync(lock);
    expect(res).toMatchObject({ ok: false, code: 'commit' });
    if (!res.ok) expect(res.error).toMatch(/taken back out/);
    expect(git(parent, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(parent, 'src/new.ts'))).toBe(false);
    expect(readFileSync(join(parent, 'src/a.ts'), 'utf8')).toBe('one\ntwo\nthree\n');
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(parentHead);
  });

  it("commits exactly the picked hunks: a new file lands, and the parent's index and worktree match the commit", async () => {
    write(child, 'src/new.ts', 'brand new\n');
    expect(await applyAll()).toMatchObject({ ok: true, appliedFiles: ['src/new.ts'] });
    expect(git(parent, 'show', '--name-status', '--format=', 'HEAD')).toBe('A\tsrc/new.ts');
    expect(git(parent, 'status', '--porcelain')).toBe('');
  });

  it('refuses when the stamp is unreadable or the task has no record, never reading against the main checkout', async () => {
    writeFileSync(join(metaDirForWorktree(child), 'task.json'), '{not json');
    const bad = await read();
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect((bad as { error: string }).error).toMatch(/could not be read/);
    writeFileSync(join(metaDirForWorktree(child), 'task.json'), JSON.stringify({ taskId: 'wtask-c', title: 'child work', createdAt: 1 }));
    setDiffNestedDepsForTests(deps({ rowOf: () => null }));
    const norow = await read();
    expect(norow.ok).toBe(false);
    if (!norow.ok) expect((norow as { error: string }).error).toMatch(/no task record/);
  });

  it('refuses once the parent branch no longer contains the commit the task started from', async () => {
    write(child, 'src/a.ts', 'one\nTWO\nthree\n');
    git(parent, 'reset', '-q', '--hard', mainHead);
    const r = await read();
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r as { error: string }).error).toMatch(/no longer contains the commit this task started from/);
    const sum = (await captured.get(IPC.DIFF_SUMMARY)!({}, child, '')) as { ok: boolean };
    expect(sum.ok).toBe(false);
  });

  it('the summary counts again when the parent moves, though the child did not', async () => {
    write(child, 'src/a.ts', 'one\nTWO\nthree\n');
    const first = (await captured.get(IPC.DIFF_SUMMARY)!({}, child, '')) as { ok: true; stateKey: string };
    expect(first.ok).toBe(true);
    write(parent, 'src/q.ts', 'more parent work\n');
    git(parent, 'add', '.');
    git(parent, 'commit', '-qm', 'Q');
    const again = (await captured.get(IPC.DIFF_SUMMARY)!({}, child, first.stateKey)) as { ok: true; stateKey: string; unchanged?: boolean };
    expect(again.unchanged).toBeUndefined();
    expect(again.stateKey).not.toBe(first.stateKey);
  });

  it('while tasks are held to one level, the diff reads against the main checkout as before', async () => {
    setDiffNestedDepsForTests(deps({ enabled: () => false, ownerOf: () => { throw new Error('read at depth 1'); } }));
    write(child, 'src/a.ts', 'one\nTWO\nthree\n');
    const r = await read();
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(realpathSync.native(r.snapshot.targetRepoPath)).toBe(realpathSync.native(repo));
      expect(r.snapshot.nestedParent).toBeUndefined();
    }
    expect(existsSync(join(parent, 'src/a.ts'))).toBe(true);
  });
});
