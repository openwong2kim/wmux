// A pane opened while the daemon is away waits for the drive of its folder.
// When the daemon is back by then, its handlers have taken over, and a shell
// started here would get no input.
import { describe, it, expect, vi } from 'vitest';

const captured = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/repo', getPath: () => '/home', on: () => undefined },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => { captured.set(channel, fn); },
    removeHandler: (channel: string) => { captured.delete(channel); },
    on: () => undefined,
    removeListener: () => undefined,
    removeAllListeners: () => undefined,
  },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {},
}));
vi.mock('../../../screenReaderService', () => ({ isScreenReaderOn: () => false, launcherVersionsIn: () => () => '2.1.316' }));
/** The drive's answer, still owed. */
const drive = vi.hoisted(() => ({ answer: () => undefined as void }));
vi.mock('../../../pty/resolvePtyCwd', async (original) => ({
  ...await original<typeof import('../../../pty/resolvePtyCwd')>(),
  resolvePtyCreateCwdForShell: () => new Promise((resolve) => { drive.answer = () => resolve({ safeCwd: '/tmp', source: 'requested' }); }),
}));

import { registerPTYHandlers } from '../pty.handler';
import { IPC } from '../../../../shared/constants';
import type { PTYManager } from '../../../pty/PTYManager';
import type { PTYBridge } from '../../../pty/PTYBridge';

/** A create that waits for its drive, and how many shells were started. */
function waitingCreate() {
  const started: string[] = [];
  const ptyManager = {
    createAsync: async ({ shell }: { shell: string }) => {
      started.push(shell);
      return { id: 'pty-1', cwd: '/tmp', shell, process: { onData: () => ({ dispose: () => undefined }) } };
    },
    write: () => undefined,
  } as unknown as PTYManager;
  const dispose = registerPTYHandlers(ptyManager, { setupDataForwarding: () => undefined } as unknown as PTYBridge);
  drive.answer = () => { throw new Error('nothing waits for the drive'); };
  const create = captured.get(IPC.PTY_CREATE)?.({}, { shell: '/bin/zsh', cwd: '/tmp', ignoreAccountBinding: true }) as Promise<{ id: string }>;
  return { create, dispose, started };
}
/** Until the create has come to its question. */
const asked = () => vi.waitFor(() => { drive.answer(); }, { timeout: 5_000 });

describe('pty:create while the daemon is away', () => {
  it('starts the shell once the drive has answered', async () => {
    const { create, dispose, started } = waitingCreate();
    await asked();
    expect((await create).id).toBe('pty-1');
    expect(started).toEqual(['/bin/zsh']);
    dispose();
  });

  it('fails when the daemon is back by then, and starts none', async () => {
    const { create, dispose, started } = waitingCreate();
    const failed = expect(create).rejects.toThrow(/the daemon is back/);
    dispose();
    await asked();
    await failed;
    expect(started).toEqual([]);
  });
});
