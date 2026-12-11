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
  it('leaves the stored PR state and the CI router alone while pull request status is off', async () => {
    mocks.entries = [{ id: 'w1', activePtyId: 'pty-1', metadata: { cwd: '/repo', gitBranch: 'feat' } }];
    mocks.observe.mockResolvedValue({ pr: null, failed: false });
    mocks.syncGet.mockResolvedValue({ hasUpstream: true, ahead: 0 });
    const svc = { presentIds: () => ['w1'], wantsPrObservation: () => true, notePr: vi.fn() };

    setPrStatusEnabled(false);
    await observePrs(svc as unknown as WorkspaceSettleService, true);
    expect(svc.notePr).not.toHaveBeenCalled();
    expect(mocks.noteCi).not.toHaveBeenCalled();

    setPrStatusEnabled(true);
    await observePrs(svc as unknown as WorkspaceSettleService, true);
    expect(svc.notePr).toHaveBeenCalledWith('w1', null, 0);
    expect(mocks.noteCi).toHaveBeenCalledWith('pty-1', null);
  });
});
