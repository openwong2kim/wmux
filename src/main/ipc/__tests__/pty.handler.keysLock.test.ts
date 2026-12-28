// The owner's Lock all while a worker's create is under way: its keys were
// resolved, several awaits pass, and the value must not reach the daemon.
import { afterEach, describe, expect, it, vi } from 'vitest';

const captured = new Map<string, (...a: unknown[]) => unknown>();
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/repo', getPath: () => '/tmp', on: () => undefined },
  ipcMain: {
    handle: (c: string, f: (...a: unknown[]) => unknown) => captured.set(c, f),
    removeHandler: () => undefined,
    on: () => undefined,
    removeListener: () => undefined,
    removeAllListeners: () => undefined,
  },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {},
  clipboard: {},
}));

const grant = vi.hoisted(() => ({ resolved: () => undefined as void }));
vi.mock('../../factory/secretGrants', () => ({
  revokeSecretGrant: () => undefined,
  secretEnvForCreate: (o: { secretGrant?: unknown } | undefined) => {
    if (o?.secretGrant === undefined) return undefined;
    grant.resolved();
    return { NPM_TOKEN: 'npm_AbCdEf0123456789xyz' };
  },
}));

import { registerPTYHandlers } from '../handlers/pty.handler';
import { setVaultLocked } from '../../factory/vaultLock';
import { IPC } from '../../../shared/constants';

async function create(options: Record<string, unknown>) {
  const rpc = vi.fn(async () => ({}));
  const daemonClient = {
    isConnected: true, writeToSession: vi.fn(), on: () => undefined, off: () => undefined, removeListener: () => undefined,
    rpc, connectSessionPipe: vi.fn(), disconnectSessionPipe: vi.fn(async () => undefined),
  };
  registerPTYHandlers({} as never, { setupDataForwarding: () => undefined } as never, daemonClient as never, () => null);
  let error: unknown;
  await Promise.resolve(captured.get(IPC.PTY_CREATE)?.({}, { cwd: process.cwd(), ...options })).catch((err: unknown) => { error = err; });
  const calls = rpc.mock.calls as unknown as Array<[string, { secretEnv?: unknown }]>;
  return { sent: calls.filter((c) => c[0] === 'daemon.createSession').map((c) => c[1].secretEnv), error: String(error ?? '') };
}

describe('Lock all during a create that carries keys', () => {
  afterEach(() => { grant.resolved = () => undefined; setVaultLocked(false); });

  it('sends nothing once locked after the keys were resolved, unlocked again since or not', async () => {
    expect((await create({ secretGrant: 'sg-1' })).sent).toEqual([{ NPM_TOKEN: 'npm_AbCdEf0123456789xyz' }]);
    for (const again of [false, true]) {
      grant.resolved = () => queueMicrotask(() => { setVaultLocked(true); if (again) setVaultLocked(false); });
      const r = await create({ secretGrant: 'sg-1' });
      expect(r.sent).toEqual([]);
      expect(r.error).toMatch(/locked all keys while it was starting/);
    }
  });

  it('leaves a pane that carries no key alone', async () => {
    setVaultLocked(true);
    expect((await create({})).sent).toEqual([undefined]);
  });
});
