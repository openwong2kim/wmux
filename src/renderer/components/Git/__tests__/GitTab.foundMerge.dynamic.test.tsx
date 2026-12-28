// @vitest-environment jsdom
//
// A merge main found on the disk waits as Ready: the bar says so and offers
// Run checks, whose press is the one thing that starts them.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useStore } from '../../../stores';
import { GitTab } from '../GitTab';
import { clearGitCaches } from '../repoCache';
import type { MergePhase, MergeSessionStatus } from '../../../../main/git/mergeSession';
import type { SessionData, Workspace } from '../../../../shared/types';

const REPO = '/repo';
const merge = (phase: MergePhase): MergeSessionStatus => ({
  sessionId: 's', baseBranch: 'main', baseCheckoutPath: REPO, sourceBranch: null, sourceOid: 'f', integrationPath: '/repo-worktrees/.wmux-merge-feat', phase, conflicts: [], changedFiles: 3,
});

let container: HTMLDivElement;
let root: Root;
let phase: MergePhase | null;
const list = vi.fn(async () => ({ ok: true, repoPath: REPO, mainPath: REPO, worktrees: [{ path: REPO, branch: 'main', headOid: '0000000', locked: null, prunable: null }] }));
const mergeVerify = vi.fn(async (): Promise<unknown> => ({ ok: true, status: merge('verifying') }));

beforeEach(() => {
  clearGitCaches();
  mergeVerify.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    diff: { resolveRepo: async () => ({ ok: true, repoPath: REPO }) },
    worktree: {
      list,
      add: vi.fn(),
      remove: vi.fn(),
      mergeStatus: async () => ({ ok: true, status: phase && merge(phase) }),
      mergeVerify,
    },
  };
  const workspace = {
    id: 'ws-1', name: 'Alpha', activePaneId: 'leaf',
    rootPane: { id: 'leaf', type: 'leaf', activeSurfaceId: 's1', surfaces: [{ id: 's1', ptyId: 'pty-1', title: 't', shell: 'bash', cwd: REPO, surfaceType: 'terminal' }] },
  } as unknown as Workspace;
  const data: SessionData = { workspaces: [workspace], activeWorkspaceId: 'ws-1', sidebarVisible: true };
  act(() => { useStore.getState().loadSession(data); useStore.setState({ toasts: [] }); });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const mount = async (shown: MergePhase) => {
  phase = shown;
  act(() => root.render(createElement(GitTab)));
  await flush();
};
const bar = () => container.querySelector('[data-git-merge-session]')?.textContent ?? '';
const runChecks = () => container.querySelector<HTMLButtonElement>('[data-git-run-checks]');

describe('GitTab: a merge found on the disk', () => {
  it('waits as Ready, and the press starts its checks', async () => {
    await mount('clean');
    expect(bar()).toContain('Ready3 files changed');
    expect([runChecks()?.textContent, runChecks()?.title]).toEqual(['Run checks', 'Run npm test and npm run lint in the merged copy']);
    expect(mergeVerify).not.toHaveBeenCalled();
    act(() => runChecks()!.click());
    expect(runChecks()!.disabled).toBe(true);
    await flush();
    expect(mergeVerify.mock.calls).toEqual([[REPO]]);
    expect(bar()).toContain('Verifying…');
    expect(runChecks()).toBeNull();
  });

  it('stays when its checks could not be started, and says why', async () => {
    mergeVerify.mockResolvedValueOnce({ ok: false, error: 'not a git repository' });
    await mount('clean');
    act(() => runChecks()!.click());
    await flush();
    expect(useStore.getState().toasts.at(-1)?.message).toBe('Run checks: not a git repository');
    expect(runChecks()!.disabled).toBe(false);
  });

  it('goes when it is no longer there, and the list is read again', async () => {
    mergeVerify.mockImplementationOnce(async () => { phase = null; return { ok: true, status: null }; });
    await mount('clean');
    list.mockClear();
    act(() => runChecks()!.click());
    await flush();
    expect(container.querySelector('[data-git-merge-session]')).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
    expect(useStore.getState().toasts).toEqual([]);
  });

  it.each(['conflicted', 'verifying', 'verified', 'failed'] as const)('offers no checks while it is %s', async (shown) => {
    await mount(shown);
    expect(bar()).toContain('main');
    expect(runChecks()).toBeNull();
  });
});
