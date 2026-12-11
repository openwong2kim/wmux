import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  observe: vi.fn(),
  syncGet: vi.fn(),
  noteCi: vi.fn(),
  entries: [] as unknown[],
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));
vi.mock('../../../metadata/PrStatusCache', () => ({ prStatusCache: { observe: mocks.observe } }));
vi.mock('../../../metadata/GitSyncStatusCache', () => ({ gitSyncStatusCache: { get: mocks.syncGet } }));
vi.mock('../../WorkspaceMirror', () => ({ getWorkspaceMirror: () => ({ getEntries: () => mocks.entries }) }));
vi.mock('../../../ipc/handlers/metadata.handler', () => ({ notePrCiObservation: mocks.noteCi }));

import { setPrStatusEnabled } from '../../../metadata/prStatusSetting';
import type { WorkspaceSettleService } from '../WorkspaceSettleService';
import { observePrs } from '../workspaceSettleHost';

afterEach(() => {
  setPrStatusEnabled(true);
  vi.clearAllMocks();
});

describe('observePrs', () => {
  it('while pull request status is off, keeps the PR state and the CI router as they were but still reads new commits', async () => {
    mocks.entries = [{ id: 'w1', activePtyId: 'pty-1', metadata: { cwd: '/repo', gitBranch: 'feat' } }];
    mocks.observe.mockResolvedValue({ pr: null, failed: false });
    mocks.syncGet.mockResolvedValue({ hasUpstream: true, ahead: 2 });
    const svc = { presentIds: () => ['w1'], wantsPrObservation: () => true, notePr: vi.fn() };

    setPrStatusEnabled(false);
    await observePrs(svc as unknown as WorkspaceSettleService, true);
    // `undefined` keeps the stored PR key; the ahead count still counts as activity.
    expect(svc.notePr).toHaveBeenCalledWith('w1', undefined, 2);
    expect(mocks.observe).not.toHaveBeenCalled();
    expect(mocks.noteCi).not.toHaveBeenCalled();
    svc.notePr.mockClear();
    mocks.syncGet.mockResolvedValue({ hasUpstream: true, ahead: 0 });

    setPrStatusEnabled(true);
    await observePrs(svc as unknown as WorkspaceSettleService, true);
    expect(svc.notePr).toHaveBeenCalledWith('w1', null, 0);
    expect(mocks.noteCi).toHaveBeenCalledWith('pty-1', null);
  });
});
