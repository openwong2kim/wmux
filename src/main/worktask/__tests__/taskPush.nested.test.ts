// #3021 PR2 — task_push for a task two or more levels down a fan-out tree:
// refused (its work reaches the repository through its parent) once tasks
// may nest; a task of a human-owned workspace pushes exactly as before.

import { describe, it, expect, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { registerTaskPushRpc } from '../../pipe/handlers/taskPush.rpc';
import { trackedTempDir } from '../../../test-utils/trackedTempDir';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

type Handler = (params: Record<string, unknown>, ctx?: unknown) => Promise<unknown>;

/** Owners: ws-task → ws-parent → ws-root (depth 2), or ws-task → ws-root. */
function guardsFor(owners: Record<string, string>, depths: Record<string, number> = {}) {
  return {
    fanoutOwnerOf: vi.fn((ws: string) => owners[ws] ?? null),
    lineageFieldsOf: vi.fn((ws: string) => (ws in owners ? (depths[ws] !== undefined ? { depth: depths[ws] } : {}) : null)),
  };
}

function setup(opts: { nested?: boolean; guards?: ReturnType<typeof guardsFor>; dispatchDepth?: number; localOrigin?: boolean }) {
  const handlers = new Map<string, Handler>();
  const push = vi.fn(async (i: { branch: string }) => ({ ok: true as const, branch: i.branch, remote: 'origin' as const, head: 'abc', output: '' }));
  const row = {
    id: 'wtask-1', ownerWorkspaceId: 'ws-parent', taskWorkspaceId: 'ws-task', status: 'working',
    dispatch: { origin: { kind: 'pane' }, ...(opts.localOrigin ? {} : { repoKey: 'github.com/acme/app' }), gitCommonDir: '/r/.git', ...(opts.dispatchDepth !== undefined ? { depth: opts.dispatchDepth } : {}) },
  };
  registerTaskPushRpc({ register: (m: string, h: Handler) => handlers.set(m, h) } as never, {
    getWindow: () => null,
    daemon: { rpc: vi.fn(async () => ({ ok: true, tasks: [{ id: 'wtask-1', status: 'open', branch: 'wtask/one', worktreePath: '/w/one' }] })) },
    getLedger: () => ({
      findOpenByTaskWorkspace: (ws: string) => (ws === 'ws-task' ? row : null),
      get: (id: string) => (id === 'wtask-1' ? row : null),
    }) as never,
    reclaimedWorkerOfPane: () => null,
    exists: () => true,
    resolveCallerWorkspace: async () => 'ws-task',
    wmuxDir: () => path.join(trackedTempDir('wmux-task-push-nested-')),
    push: push as never,
    repoDefaultBranch: async () => 'main',
    ...(opts.nested !== undefined ? { nestedTasks: () => opts.nested as boolean } : {}),
    ...(opts.guards ? { guards: opts.guards } : {}),
  });
  return { call: handlers.get('task.push')!, push };
}
const local = { origin: 'local' };
const DEPTH_2 = { 'ws-task': 'ws-parent', 'ws-parent': 'ws-root' };

describe('task.push — a nested task (#3021 PR2)', () => {
  it('is refused with a reason naming its parent, and nothing is pushed', async () => {
    const h = setup({ nested: true, guards: guardsFor(DEPTH_2) });
    expect(await h.call({ senderPtyId: 'pty-1' }, local)).toMatchObject({
      ok: false,
      error: { code: 'FAILED_PRECONDITION', message: expect.stringMatching(/2 levels down.*reaches the repository through its parent/) },
    });
    expect(h.push).not.toHaveBeenCalled();
  });

  it('gets the parent refusal even when its origin is a local path (no repo key recorded)', async () => {
    const h = setup({ nested: true, guards: guardsFor(DEPTH_2), localOrigin: true });
    expect(await h.call({ senderPtyId: 'pty-1' }, local)).toMatchObject({
      ok: false,
      error: { code: 'FAILED_PRECONDITION', message: expect.stringMatching(/reaches the repository through its parent/) },
    });
    // A task one level down with that origin keeps the origin refusal.
    const top = setup({ nested: true, guards: guardsFor({ 'ws-task': 'ws-root' }, { 'ws-task': 1 }), dispatchDepth: 1, localOrigin: true });
    expect(await top.call({ senderPtyId: 'pty-1' }, local)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/recorded no origin/) } });
    expect(h.push).not.toHaveBeenCalled();
  });

  it('is refused when only its row or its stamp records the level', async () => {
    const byRow = setup({ nested: true, guards: guardsFor({ 'ws-task': 'ws-parent' }), dispatchDepth: 2 });
    expect(await byRow.call({ senderPtyId: 'pty-1' }, local)).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION' } });
    const byStamp = setup({ nested: true, guards: guardsFor({ 'ws-task': 'ws-parent' }, { 'ws-task': 3 }) });
    expect(await byStamp.call({ senderPtyId: 'pty-1' }, local)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/3 levels down/) } });
    expect(byRow.push).not.toHaveBeenCalled();
    expect(byStamp.push).not.toHaveBeenCalled();
  });

  it('is refused when the lineage store cannot be read', async () => {
    const guards = guardsFor(DEPTH_2);
    guards.fanoutOwnerOf.mockImplementation(() => {
      throw new Error('torn');
    });
    const h = setup({ nested: true, guards });
    expect(await h.call({ senderPtyId: 'pty-1' }, local)).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION', message: expect.stringMatching(/lineage store could not be read/) } });
    expect(h.push).not.toHaveBeenCalled();
  });
});

describe('task.push — depth 1 unchanged (#3021 PR2)', () => {
  it('a task of a human-owned workspace still pushes once tasks may nest', async () => {
    const h = setup({ nested: true, guards: guardsFor({ 'ws-task': 'ws-root' }, { 'ws-task': 1 }), dispatchDepth: 1 });
    expect(await h.call({ senderPtyId: 'pty-1' }, local)).toMatchObject({ ok: true, branch: 'wtask/one', taskId: 'wtask-1' });
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it('at today\'s settings a task one level down pushes, and the lineage store is never read', async () => {
    const guards = guardsFor({ 'ws-task': 'ws-root' });
    const h = setup({ nested: false, guards, dispatchDepth: 1 });
    expect(await h.call({ senderPtyId: 'pty-1' }, local)).toMatchObject({ ok: true, branch: 'wtask/one' });
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(guards.fanoutOwnerOf).not.toHaveBeenCalled();
    expect(guards.lineageFieldsOf).not.toHaveBeenCalled();
  });
});

describe('task.push — the level its row records always counts (#3021)', () => {
  it('a row recording level 2 is refused while no nested stamp is left, without reading the lineage', async () => {
    const guards = guardsFor({});
    const h = setup({ nested: false, guards, dispatchDepth: 2 });
    expect(await h.call({ senderPtyId: 'pty-1' }, local)).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION', message: expect.stringMatching(/2 levels down/) } });
    expect(h.push).not.toHaveBeenCalled();
    expect(guards.fanoutOwnerOf).not.toHaveBeenCalled();
  });

  it('a row recording level 2 is refused while the lineage store cannot be read', async () => {
    const guards = guardsFor(DEPTH_2);
    guards.fanoutOwnerOf.mockImplementation(() => {
      throw new Error('torn');
    });
    const h = setup({ nested: false, guards, dispatchDepth: 2 });
    expect(await h.call({ senderPtyId: 'pty-1' }, local)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/2 levels down/) } });
    expect(h.push).not.toHaveBeenCalled();
  });
});
