// `codex --version` for the hooks floor goes through runCli, never a
// `shell: true` spawn: on Windows that printed Node 24's DEP0190 warning on
// every install. No real codex is run: runCli and child_process are mocked.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { runCliMock, spawnSyncMock } = vi.hoisted(() => ({ runCliMock: vi.fn(), spawnSyncMock: vi.fn() }));
vi.mock('../../../shared/runCli', () => ({ runCli: runCliMock }));
vi.mock('child_process', async (importOriginal) => ({ ...(await importOriginal<typeof import('child_process')>()), spawnSync: spawnSyncMock }));
vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:child_process')>()), spawnSync: spawnSyncMock }));

import { probeCodexVersion } from '../setupHooks';

beforeEach(() => {
  runCliMock.mockReset();
  spawnSyncMock.mockReset();
});

describe('probeCodexVersion', () => {
  it('asks runCli for `codex --version` (no shell spawn) and returns its trimmed answer', async () => {
    runCliMock.mockResolvedValue('codex-cli 0.166.0\n');
    expect(await probeCodexVersion()).toBe('codex-cli 0.166.0');
    expect(runCliMock).toHaveBeenCalledWith('codex', ['--version'], expect.objectContaining({ timeoutMs: 5000 }));
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('a missing, failing or silent codex is no version', async () => {
    runCliMock.mockRejectedValueOnce(Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }));
    expect(await probeCodexVersion()).toBeNull();
    runCliMock.mockRejectedValueOnce(new Error('exit 1'));
    expect(await probeCodexVersion()).toBeNull();
    runCliMock.mockResolvedValueOnce('  \n');
    expect(await probeCodexVersion()).toBeNull();
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });
});
