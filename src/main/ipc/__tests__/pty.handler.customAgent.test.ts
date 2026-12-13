// A pane create through the real handler, daemon and local: a line that
// starts a custom agent the person has not allowed creates no session and
// types nothing.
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
const gate = vi.hoisted(() => ({ allowed: false }));
vi.mock('../../worktask/customAgentApprovals', async (actual) => ({
  ...(await actual<typeof import('../../worktask/customAgentApprovals')>()),
  customAgentLaunchCheck: (stem: string) => (stem !== 'tern' || gate.allowed
    ? { ok: true }
    : { ok: false, reason: 'needs-approval', name: 'Tern', error: 'the custom agent "Tern" has not been allowed to start' }),
}));

import { registerPTYHandlers } from '../handlers/pty.handler';
import { IPC } from '../../../shared/constants';

afterEach(() => { gate.allowed = false; captured.clear(); });

function daemon() {
  const rpc = vi.fn(async () => ({}));
  const client = {
    isConnected: true,
    writeToSession: vi.fn(),
    on: () => undefined,
    off: () => undefined,
    removeListener: () => undefined,
    rpc,
    connectSessionPipe: vi.fn(),
    disconnectSessionPipe: vi.fn(async () => undefined),
  };
  return { client, rpc };
}

const createdSession = (rpc: ReturnType<typeof vi.fn>) => rpc.mock.calls.some((c) => (c as unknown[])[0] === 'daemon.createSession');

describe('pty create and custom agents', () => {
  it('daemon mode: refuses an agent not allowed yet, before any session', async () => {
    const { client, rpc } = daemon();
    registerPTYHandlers({} as never, { setupDataForwarding: () => undefined } as never, client as never, () => null);
    const create = captured.get(IPC.PTY_CREATE)!;
    await expect(Promise.resolve(create({}, { cwd: process.cwd(), initialCommand: 'tern chat' }))).rejects.toThrow(/not been allowed/);
    expect(createdSession(rpc)).toBe(false);
    expect(client.writeToSession).not.toHaveBeenCalled();
  });

  it('daemon mode: an allowed one reaches the daemon', async () => {
    gate.allowed = true;
    const { client, rpc } = daemon();
    registerPTYHandlers({} as never, { setupDataForwarding: () => undefined } as never, client as never, () => null);
    await Promise.resolve(captured.get(IPC.PTY_CREATE)!({}, { cwd: process.cwd(), initialCommand: 'tern chat' })).catch(() => undefined);
    expect(createdSession(rpc)).toBe(true);
  });

  it('local mode: refuses it before any process is spawned', async () => {
    const createAsync = vi.fn(async () => { throw new Error('spawned'); });
    registerPTYHandlers({ createAsync, create: createAsync } as never, { setupDataForwarding: () => undefined } as never, null as never, () => null);
    await expect(Promise.resolve(captured.get(IPC.PTY_CREATE)!({}, { cwd: process.cwd(), initialCommand: 'tern chat' }))).rejects.toThrow(/not been allowed/);
    expect(createAsync).not.toHaveBeenCalled();
  });
});
