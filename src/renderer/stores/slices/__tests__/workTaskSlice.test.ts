import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { createWorkTaskSlice, type WorkTaskSlice } from '../workTaskSlice';
import type { WorkTask } from '../../../../shared/workTask';

// WorkTaskSlice는 StoreState 전체가 아니라 자기 상태만 건드리므로 최소 목 스토어로
// 검증한다.
function createTestStore() {
  return create<WorkTaskSlice>()(
    immer((...args) => ({
      // @ts-expect-error — 최소 목 스토어는 전체 StoreState와 일치하지 않는다.
      ...createWorkTaskSlice(...args),
    })),
  );
}

/** 미션 픽스처 헬퍼(필수 필드만 채운다 — 렌더러는 read-only 소비자). */
function mission(over: Partial<WorkTask> & Pick<WorkTask, 'id' | 'title'>): WorkTask {
  const ref = { principalId: 'p', verifiedWorkspaceId: over.owner?.verifiedWorkspaceId ?? 'parent-a' };
  return {
    status: 'open',
    missionChannelId: `chan-${over.id}`,
    createdAt: 0,
    createdBy: ref,
    owner: ref,
    ...over,
  } as WorkTask;
}

describe('workTaskSlice', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
  });

  it('setMissions가 부모별로 캐싱하고 paneGroupId 역인덱스를 만든다', () => {
    store.getState().setMissions('parent-a', [
      mission({ id: 'wtask-1', title: 'A', paneGroupId: 'child-1' }),
      mission({ id: 'wtask-2', title: 'B', paneGroupId: 'child-2' }),
    ]);
    expect(store.getState().missionsByWorkspace['parent-a']).toHaveLength(2);
    expect(store.getState().getMissionForPaneGroup('child-1')?.id).toBe('wtask-1');
    expect(store.getState().getMissionForPaneGroup('child-2')?.title).toBe('B');
  });

  it('paneGroupId 미물질화(fan-out 진행 중) 태스크는 역인덱스에서 빠진다', () => {
    store.getState().setMissions('parent-a', [
      mission({ id: 'wtask-1', title: 'A' }), // paneGroupId 없음
    ]);
    expect(store.getState().missionsByWorkspace['parent-a']).toHaveLength(1);
    expect(store.getState().getMissionForPaneGroup('child-1')).toBeUndefined();
  });

  it('여러 부모의 미션을 하나의 paneGroupId 인덱스로 합친다', () => {
    store.getState().setMissions('parent-a', [mission({ id: 'wtask-1', title: 'A', paneGroupId: 'child-1' })]);
    store.getState().setMissions('parent-b', [mission({ id: 'wtask-9', title: 'Z', paneGroupId: 'child-9', owner: { principalId: 'p', verifiedWorkspaceId: 'parent-b' } })]);
    expect(store.getState().getMissionForPaneGroup('child-1')?.id).toBe('wtask-1');
    expect(store.getState().getMissionForPaneGroup('child-9')?.id).toBe('wtask-9');
  });

  it('setMissions 재호출은 그 부모의 목록만 통째로 교체한다(다른 부모 보존)', () => {
    store.getState().setMissions('parent-a', [mission({ id: 'wtask-1', title: 'A', paneGroupId: 'child-1' })]);
    store.getState().setMissions('parent-b', [mission({ id: 'wtask-2', title: 'B', paneGroupId: 'child-2' })]);
    // parent-a를 빈 목록으로 교체 → child-1 인덱스 사라지고 parent-b는 유지.
    store.getState().setMissions('parent-a', []);
    expect(store.getState().getMissionForPaneGroup('child-1')).toBeUndefined();
    expect(store.getState().getMissionForPaneGroup('child-2')?.id).toBe('wtask-2');
  });

  it('clearMissionsFor는 부모 캐시와 그 역인덱스를 제거한다', () => {
    store.getState().setMissions('parent-a', [mission({ id: 'wtask-1', title: 'A', paneGroupId: 'child-1' })]);
    store.getState().clearMissionsFor('parent-a');
    expect(store.getState().missionsByWorkspace['parent-a']).toBeUndefined();
    expect(store.getState().getMissionForPaneGroup('child-1')).toBeUndefined();
  });

  describe('J3 §3 registerTaskPtys (onExhausted 토스트 매핑)', () => {
    it('ptyId→태스크 매핑을 등록하고 worktreePath를 보존한다', () => {
      store.getState().registerTaskPtys([
        { ptyId: 'pty-1', taskId: 'wtask-1', title: 'A', worktreePath: '/wt/a' },
        { ptyId: 'pty-2', taskId: 'wtask-2', title: 'B' }, // worktreePath 없음(미물질화).
      ]);
      expect(store.getState().taskPtyRegistry['pty-1']).toEqual({ taskId: 'wtask-1', title: 'A', worktreePath: '/wt/a' });
      expect(store.getState().taskPtyRegistry['pty-2']).toEqual({ taskId: 'wtask-2', title: 'B' });
    });

    it('빈 ptyId 항목은 건너뛴다', () => {
      store.getState().registerTaskPtys([{ ptyId: '', taskId: 'x', title: 'X' }]);
      expect(Object.keys(store.getState().taskPtyRegistry)).toHaveLength(0);
    });
  });

  describe('J3 §4 setPaneGroupDeparted (이탈 뱃지)', () => {
    it('이탈 cwd를 설정하고 null로 해제한다', () => {
      store.getState().setPaneGroupDeparted('child-1', '/somewhere/else');
      expect(store.getState().departedPaneGroups['child-1']).toBe('/somewhere/else');
      store.getState().setPaneGroupDeparted('child-1', null);
      expect(store.getState().departedPaneGroups['child-1']).toBeUndefined();
    });

    it('빈 paneGroupId는 무시한다', () => {
      store.getState().setPaneGroupDeparted('', '/x');
      expect(Object.keys(store.getState().departedPaneGroups)).toHaveLength(0);
    });
  });

  describe('refreshMissions (브리지 경유)', () => {
    afterEach(() => {
      delete (globalThis as { window?: unknown }).window;
    });

    it('rpc.invoke 봉투({result:{ok,tasks}})를 벗겨 setMissions에 투영한다', async () => {
      const listFn = vi.fn().mockResolvedValue({
        ok: true,
        result: { ok: true, tasks: [mission({ id: 'wtask-1', title: 'A', paneGroupId: 'child-1' })] },
      });
      (globalThis as { window?: unknown }).window = { __wmuxMissionRpc: { list: listFn } };

      await store.getState().refreshMissions('parent-a');

      expect(listFn).toHaveBeenCalledWith({ verifiedWorkspaceId: 'parent-a' });
      expect(store.getState().getMissionForPaneGroup('child-1')?.id).toBe('wtask-1');
    });

    it('브리지 미설치/거부/비배열 응답은 조용한 no-op(캐시 불변)', async () => {
      // 브리지 없음.
      (globalThis as { window?: unknown }).window = {};
      await store.getState().refreshMissions('parent-a');
      expect(store.getState().missionsByWorkspace['parent-a']).toBeUndefined();

      // ok=false 봉투.
      (globalThis as { window?: unknown }).window = {
        __wmuxMissionRpc: { list: vi.fn().mockResolvedValue({ ok: false }) },
      };
      await store.getState().refreshMissions('parent-a');
      expect(store.getState().missionsByWorkspace['parent-a']).toBeUndefined();
    });

    it('빈 verifiedWorkspaceId는 브리지를 부르지 않는다', async () => {
      const listFn = vi.fn();
      (globalThis as { window?: unknown }).window = { __wmuxMissionRpc: { list: listFn } };
      await store.getState().refreshMissions('');
      expect(listFn).not.toHaveBeenCalled();
    });
  });

  // #2372 — one missions pass is one batched task.mission.list, not one per
  // workspace, and leaves the cache exactly as N single reads did.
  describe('refreshMissionsForOwners (batched)', () => {
    afterEach(() => {
      delete (globalThis as { window?: unknown }).window;
    });

    const owners = Array.from({ length: 107 }, (_, i) => `parent-${i}`);
    const tasksOf = (owner: string): WorkTask[] =>
      owner.endsWith('7')
        ? [mission({ id: `wtask-${owner}`, title: owner, paneGroupId: `child-${owner}`, owner: { principalId: 'p', verifiedWorkspaceId: owner } as WorkTask['owner'] })]
        : [];
    /** The daemon's reply, wrapped in the rpc.invoke envelope. */
    const single = (id: string) => ({ ok: true, result: { ok: true, verifiedWorkspaceId: id, tasks: tasksOf(id) } });

    it('one call for every owner, and the same cache as one refreshMissions per owner', async () => {
      const batchFn = vi.fn(async (p: Record<string, unknown>) => ({
        ok: true,
        result: {
          ok: true,
          results: (p.verifiedWorkspaceIds as string[]).map((id) => ({ verifiedWorkspaceId: id, ok: true, tasks: tasksOf(id) })),
        },
      }));
      (globalThis as { window?: unknown }).window = { __wmuxMissionRpc: { list: batchFn } };
      await store.getState().refreshMissionsForOwners(owners);
      expect(batchFn).toHaveBeenCalledTimes(1);
      expect(batchFn).toHaveBeenCalledWith({ verifiedWorkspaceIds: owners });

      const reference = createTestStore();
      const singleFn = vi.fn(async (p: Record<string, unknown>) => single(p.verifiedWorkspaceId as string));
      (globalThis as { window?: unknown }).window = { __wmuxMissionRpc: { list: singleFn } };
      await Promise.all(owners.map((id) => reference.getState().refreshMissions(id)));
      expect(singleFn).toHaveBeenCalledTimes(owners.length);

      expect(store.getState().missionsByWorkspace).toEqual(reference.getState().missionsByWorkspace);
      expect(store.getState().missionByPaneGroup).toEqual(reference.getState().missionByPaneGroup);
      expect(Object.keys(store.getState().missionsByWorkspace)).toHaveLength(owners.length);
    });

    it('a daemon without the batch: falls back to one call per owner, same cache', async () => {
      const listFn = vi.fn(async (p: Record<string, unknown>) =>
        typeof p.verifiedWorkspaceId === 'string'
          ? single(p.verifiedWorkspaceId)
          : { ok: true, result: { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'verifiedWorkspaceId is required' } } },
      );
      (globalThis as { window?: unknown }).window = { __wmuxMissionRpc: { list: listFn } };
      await store.getState().refreshMissionsForOwners(['parent-7', 'parent-8']);
      expect(listFn.mock.calls.map((c) => c[0])).toEqual([
        { verifiedWorkspaceIds: ['parent-7', 'parent-8'] },
        { verifiedWorkspaceId: 'parent-7' },
        { verifiedWorkspaceId: 'parent-8' },
      ]);
      expect(store.getState().getMissionForPaneGroup('child-parent-7')?.id).toBe('wtask-parent-7');
      expect(store.getState().missionsByWorkspace['parent-8']).toEqual([]);
    });

    it('an owner refused inside the batch keeps its cache; the others update', async () => {
      store.getState().setMissions('parent-1', [mission({ id: 'wtask-keep', title: 'keep', paneGroupId: 'child-keep' })]);
      (globalThis as { window?: unknown }).window = {
        __wmuxMissionRpc: {
          list: vi.fn().mockResolvedValue({
            ok: true,
            result: {
              ok: true,
              results: [
                { verifiedWorkspaceId: 'parent-1', ok: false, error: { code: 'NOT_AUTHORIZED', message: 'x' } },
                { verifiedWorkspaceId: 'parent-7', ok: true, tasks: tasksOf('parent-7') },
              ],
            },
          }),
        },
      };
      await store.getState().refreshMissionsForOwners(['parent-1', 'parent-7']);
      expect(store.getState().getMissionForPaneGroup('child-keep')?.id).toBe('wtask-keep');
      expect(store.getState().getMissionForPaneGroup('child-parent-7')?.id).toBe('wtask-parent-7');
    });

    // The ledger lives in main; the mission pass (the 15 s poll included)
    // re-reads which task workspaces' ledger rows ended, for the sidebar's
    // finished rule. A failed read keeps the last answer.
    it('records the task workspaces whose ledger row ended, with every pass', async () => {
      store.setState({ workspaces: [{ id: 'child-a' }, { id: 'child-b' }] } as never);
      const lineage = vi.fn().mockResolvedValue({
        'child-a': { owner: 'parent-1', at: 1, ledgerEnded: true },
        'child-b': { owner: 'parent-1', at: 1 },
      });
      const list = vi.fn().mockResolvedValue({ ok: true, result: { ok: true, results: [] } });
      (globalThis as { window?: unknown }).window = { __wmuxMissionRpc: { list }, electronAPI: { fanout: { lineage } } };
      await store.getState().refreshMissionsForOwners(['parent-1']);
      expect(lineage).toHaveBeenCalledWith(['child-a', 'child-b']);
      expect(store.getState().taskLedgerEnded).toEqual({ 'child-a': true });
      lineage.mockRejectedValueOnce(new Error('main not ready'));
      await store.getState().refreshMissionsForOwners(['parent-1']);
      expect(store.getState().taskLedgerEnded).toEqual({ 'child-a': true });
      lineage.mockResolvedValueOnce({ 'child-a': { owner: 'parent-1', at: 1 } });
      await store.getState().refreshMissionsForOwners(['parent-1']);
      expect(store.getState().taskLedgerEnded).toEqual({});
    });

    it('asks in chunks the lineage handler answers whole (512 ids), one map from all of them', async () => {
      const ids = Array.from({ length: 513 }, (_, i) => `child-${i}`);
      store.setState({ workspaces: ids.map((id) => ({ id })) } as never);
      const lineage = vi.fn(async (asked: string[]) =>
        Object.fromEntries(asked.filter((id) => id === 'child-0' || id === 'child-512').map((id) => [id, { owner: 'o', at: 1, ledgerEnded: true }])));
      (globalThis as { window?: unknown }).window = { electronAPI: { fanout: { lineage } } };
      await store.getState().refreshTaskLedgerEnded();
      expect(lineage.mock.calls.map((c) => c[0].length)).toEqual([512, 1]);
      expect(store.getState().taskLedgerEnded).toEqual({ 'child-0': true, 'child-512': true });
    });

    it('keeps the checks of open tasks from the same read, shape-checked; a failed read keeps the last answer', async () => {
      store.setState({ workspaces: [{ id: 'child-a' }, { id: 'child-b' }, { id: 'child-c' }, { id: 'child-d' }] } as never);
      const red = { grade: 'red', url: 'https://github.com/o/r/pull/7', prNumber: 7, headSha: 'cccccccccccccccccccccccccccccccccccccccc', failing: ['lint'] };
      const lineage = vi.fn(async () => ({
        'child-a': { owner: 'o', at: 1, prChecks: red },
        'child-b': { owner: 'o', at: 1, prChecks: { grade: 'green', url: 'https://github.com/o/r/pull/7', prNumber: 7, headSha: 'cccccccccccccccccccccccccccccccccccccccc' } },
        'child-c': { owner: 'o', at: 1, prChecks: { grade: 'pending', url: 'https://github.com/o/r/pull/7', prNumber: -1, headSha: 'cccccccccccccccccccccccccccccccccccccccc' } },
        'child-d': { owner: 'o', at: 1, prChecks: { grade: 'pending', url: 'javascript:alert(1)', prNumber: 7, headSha: 'cccccccccccccccccccccccccccccccccccccccc' } },
      }));
      (globalThis as { window?: unknown }).window = { electronAPI: { fanout: { lineage } } };
      await store.getState().refreshTaskLedgerEnded();
      expect(store.getState().taskPrChecks).toEqual({ 'child-a': red });
      const kept = store.getState().taskPrChecks;
      await store.getState().refreshTaskLedgerEnded();
      expect(store.getState().taskPrChecks).toBe(kept);
      lineage.mockRejectedValueOnce(new Error('main not ready'));
      await store.getState().refreshTaskLedgerEnded();
      expect(store.getState().taskPrChecks).toEqual({ 'child-a': red });
      lineage.mockResolvedValueOnce({ 'child-a': { owner: 'o', at: 1 } } as never);
      await store.getState().refreshTaskLedgerEnded();
      expect(store.getState().taskPrChecks).toEqual({});
    });
  });
});

describe('workspace-lifetime binding — closeMissionForRemovedWorkspace', () => {
  interface MockedWindow {
    __wmuxMissionRpc?: {
      list: (p: Record<string, unknown>) => Promise<unknown>;
      close: (p: Record<string, unknown>) => Promise<unknown>;
    };
  }
  const g = globalThis as unknown as { window?: MockedWindow };

  function withMissionRpc(): { calls: Array<{ method: string; params: Record<string, unknown> }> } {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    g.window = {
      __wmuxMissionRpc: {
        list: async (params) => {
          calls.push({ method: 'list', params });
          return { ok: true, tasks: [] };
        },
        close: async (params) => {
          calls.push({ method: 'close', params });
          return { ok: true };
        },
      },
    };
    return { calls };
  }

  afterEach(() => {
    delete g.window;
  });

  it('closes the open mission of a deleted task workspace under the owner identity', async () => {
    const { calls } = withMissionRpc();
    const store = createTestStore();
    store.getState().setMissions('parent-a', [
      mission({ id: 'wtask-1', title: 'A', paneGroupId: 'child-1' }),
    ]);

    await store.getState().closeMissionForRemovedWorkspace('child-1');

    const close = calls.find((c) => c.method === 'close');
    expect(close).toBeDefined();
    expect(close?.params).toEqual({ taskId: 'wtask-1', verifiedWorkspaceId: 'parent-a' });
  });

  it('does not call close when the mission is already closed or no mission matches', async () => {
    const { calls } = withMissionRpc();
    const store = createTestStore();
    store.getState().setMissions('parent-a', [
      mission({ id: 'wtask-1', title: 'A', paneGroupId: 'child-1', status: 'closed', closedAt: 1 }),
    ]);

    await store.getState().closeMissionForRemovedWorkspace('child-1');
    await store.getState().closeMissionForRemovedWorkspace('child-unknown');

    expect(calls.filter((c) => c.method === 'close')).toHaveLength(0);
  });

  it('warns and skips the cache refetch when the daemon rejects the close', async () => {
    // Regression: this call was fire-and-forget, so a 100% NOT_AUTHORIZED failure was symptomless.
    const calls: string[] = [];
    g.window = {
      __wmuxMissionRpc: {
        list: async () => {
          calls.push('list');
          return { ok: true, tasks: [] };
        },
        close: async () => {
          calls.push('close');
          return { ok: false, error: { code: 'NOT_AUTHORIZED', message: 'nope' } };
        },
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
    const store = createTestStore();
    store.getState().setMissions('parent-a', [
      mission({ id: 'wtask-1', title: 'A', paneGroupId: 'child-1' }),
    ]);

    await store.getState().closeMissionForRemovedWorkspace('child-1');

    expect(calls).toEqual(['close']); // No list refetch after a rejection.
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('is a silent no-op with no bridge installed or no daemon (the sidebar looks only at workspace existence)', async () => {
    g.window = {}; // A renderer with no bridge installed (before useRpcBridge mounts).
    const store = createTestStore();
    store.getState().setMissions('parent-a', [
      mission({ id: 'wtask-1', title: 'A', paneGroupId: 'child-1' }),
    ]);
    await expect(
      store.getState().closeMissionForRemovedWorkspace('child-1'),
    ).resolves.toBeUndefined();
  });
});

// ─── Transport-path regression (source level) ─────────────────────────────────
// `task.mission.close` is registered as mutating on the pipe RpcRouter, and that
// forwarder blocks every mutating call whose senderPtyId it cannot resolve with
// NOT_AUTHORIZED. A renderer call has no PTY, so sending it via `rpc.invoke` fails
// silently 100% of the time. Runtime mocks cannot catch this (both paths return a
// promise), so we pin the bridge source itself.
// (Same source-assertion convention as workspaceSlice.retentionMigration.test.ts.)
describe('mission close transport path (regression)', () => {
  it('routes the close bridge through mutateChannelLocal, not rpc.invoke', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(process.cwd(), 'src/renderer/hooks/useRpcBridge.ts'), 'utf8');
    expect(src).toContain("mutateChannelLocal('task.mission.close'");
    expect(src).not.toContain("invoke('task.mission.close'");
  });
});

// ─── Deleting a parent workspace must not hide still-live child missions (regression) ──
// If removeWorkspace unconditionally calls clearMissionsFor with the parent id, even
// missions whose child workspace is still alive are wiped out (they vanish from the
// sidebar, and later, when the child is deleted, closeMissionForRemovedWorkspace can no
// longer find the task).
describe('parent mission cache preservation (regression)', () => {
  it('does not let removeWorkspace call clearMissionsFor unconditionally', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(process.cwd(), 'src/renderer/stores/slices/workspaceSlice.ts'), 'utf8');
    expect(src).not.toContain('clearMissionsFor?.(id)');
    // The child-id-keyed close wiring must still be in place.
    expect(src).toContain('closeMissionForRemovedWorkspace?.(id)');
  });
});
