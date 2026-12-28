import { afterEach, expect, it, vi } from 'vitest';
import { setVaultLocked } from '../../../factory/vaultLock';
import type { BrowserWindow } from 'electron';
import type { ConnectorOAuth } from '../../../connectors/connectorOAuth';
import type { Connector } from '../../../../shared/botConnector';
const mocks = vi.hoisted(() => ({ handle: vi.fn(), remove: vi.fn(), get: vi.fn(), release: vi.fn(), again: vi.fn(), gateway: vi.fn(), close: vi.fn(), access: vi.fn(), library: vi.fn() }));
vi.mock('../../../../daemon/config', () => ({ getWmuxDir: () => '/unused' }));
vi.mock('../../../connectors/terminalLaunch', () => ({ createTerminalLaunch: () => ({ command: '/private/launch', close: () => undefined }) }));
vi.mock('electron', () => ({ ipcMain: { handle: mocks.handle, removeHandler: mocks.remove } }));
vi.mock('../../../factory/connectorStore', () => ({ getConnectorStore: () => ({ get: mocks.get, forBot: () => [] }), onConnectorLibraryChanged: (fn: () => void) => { mocks.library.mockImplementation(fn); return () => undefined; } }));
vi.mock('../../../factory/secretStore', () => ({ getSecretStore: () => ({ release: mocks.release }) }));
vi.mock('../../../connectors/terminalGateway', () => ({ createTerminalGateway: mocks.gateway }));
vi.mock('../../../connectors/terminalSession', () => ({ bindTerminalSession: async () => ({ authorize: async () => { mocks.access(); }, ready: async () => undefined, write: () => true, watch: () => () => undefined }), terminalContext: async () => ({ workspaces: [], panes: [] }) }));
import { appsNotOf } from '../../../connectors/appPanes';
import { registerConnectorTerminalHandlers } from '../connectorTerminal.handler';
const connector: Connector = { id: 'con-12345678', name: 'test-service', transport: 'http', remote: { url: 'https://example.com/mcp', headers: {} }, secrets: [{ secret: 'API_KEY', as: 'header', header: 'Authorization', scheme: 'bearer' }], tools: { mode: 'listed', allowed: ['read'] }, scope: { kind: 'bots', botIds: [] }, offFor: [], enabled: true, createdAt: 1, updatedAt: 1 };
let cleanup: () => void;
afterEach(() => { cleanup?.(); vi.useRealTimers(); vi.resetAllMocks(); });
function setup() {
  const frame = {}; const sender = { mainFrame: frame };
  const window = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow;
  mocks.get.mockReturnValue(connector);
  mocks.again.mockReturnValue({ API_KEY: 'do-not-expose' }); mocks.release.mockReturnValue({ ok: true, again: mocks.again });
  mocks.gateway.mockResolvedValue({ url: `http://127.0.0.1:1234/${'a'.repeat(43)}`, close: mocks.close });
  const oauth = { status: () => ({ status: 'unavailable' }), revision: () => 0 } as unknown as ConnectorOAuth;
  cleanup = registerConnectorTerminalHandlers(() => window, oauth);
  return { event: { sender, senderFrame: frame }, invoke: mocks.handle.mock.calls.find((c) => c[0] === 'connectors:terminal')![1] };
}
it('rejects foreign frames and invalid selection before reading keys', async () => {
  const { event, invoke } = setup();
  expect(await invoke({ ...event, senderFrame: {} }, connector.id, 'claude', 'daemon-test')).toEqual({ ok: false });
  expect(await invoke(event, '../x', 'claude')).toEqual({ ok: false });
  expect(await invoke(event, connector.id, 'sh')).toEqual({ ok: false });
  expect(mocks.release).not.toHaveBeenCalled();
});
it.skipIf(process.platform === 'win32')('keeps credentials main-side and adds an isolated server without replacing global config', async () => {
  const { event, invoke } = setup();
  const result = await invoke(event, connector.id, 'claude', 'daemon-test');
  expect(result.ok).toBe(true);
  expect(result).toEqual({ ok: true });
  expect(JSON.stringify(result)).not.toMatch(/command|do-not-expose|private/);
  expect(await mocks.gateway.mock.calls[0][0].headers()).toEqual({ Authorization: 'Bearer do-not-expose' });
  // Recorded once for the lease; each request asks the rules again.
  expect(mocks.release).toHaveBeenCalledTimes(1);
  mocks.again.mockReturnValue(null);
  await expect(mocks.gateway.mock.calls[0][0].headers()).rejects.toThrow();
  cleanup(); expect(mocks.close).toHaveBeenCalled();
  // Its agent still knows what it read.
  expect([appsNotOf('daemon-test', 'bot-0000000a'), appsNotOf('daemon-other', 'bot-0000000a')]).toEqual([['test-service'], []]);
});
it.skipIf(process.platform === 'win32')('refuses disabled connections, empty permissions and missing keys', async () => {
  const { event, invoke } = setup();
  mocks.get.mockReturnValue({ ...connector, enabled: false });
  expect(await invoke(event, connector.id, 'codex', 'daemon-test')).toEqual({ ok: false });
  mocks.get.mockReturnValue({ ...connector, tools: { mode: 'listed', allowed: [] } });
  expect(await invoke(event, connector.id, 'codex', 'daemon-test')).toEqual({ ok: false });
  mocks.get.mockReturnValue(connector); mocks.release.mockReturnValue({ ok: false, refusal: { code: 'log_unwritable', names: ['API_KEY'] } });
  expect(await invoke(event, connector.id, 'codex', 'daemon-test')).toEqual({ ok: false, reason: 'not-recorded' });
  expect(mocks.gateway).not.toHaveBeenCalled();
});
it.skipIf(process.platform === 'win32')('Lock all closes a lease that uses a key', async () => {
  const { event, invoke } = setup();
  expect(await invoke(event, connector.id, 'claude', 'daemon-test')).toEqual({ ok: true });
  setVaultLocked(true); setVaultLocked(false);
  expect(mocks.close).toHaveBeenCalledTimes(1);
});
it.skipIf(process.platform === 'win32')('expires an unused launch after two minutes', async () => {
  vi.useFakeTimers(); const { event, invoke } = setup();
  expect(await invoke(event, connector.id, 'claude', 'daemon-test')).toEqual({ ok: true });
  await vi.advanceTimersByTimeAsync(119_999); expect(mocks.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); expect(mocks.close).toHaveBeenCalledTimes(1);
});
it.skipIf(process.platform === 'win32')('extends a used lease once without renewing it on every request', async () => {
  vi.useFakeTimers(); const { event, invoke } = setup();
  expect(await invoke(event, connector.id, 'claude', 'daemon-test')).toEqual({ ok: true });
  await mocks.gateway.mock.calls[0][0].authorize();
  await vi.advanceTimersByTimeAsync(120_000); expect(mocks.close).not.toHaveBeenCalled();
  await mocks.gateway.mock.calls[0][0].authorize();
  await vi.advanceTimersByTimeAsync(3_480_000); expect(mocks.close).toHaveBeenCalledTimes(1);
});
it.skipIf(process.platform === 'win32')('a library change ends a lease only when its own connection changed or its terminal lost access', async () => {
  const { event, invoke } = setup();
  expect(await invoke(event, connector.id, 'claude', 'daemon-test')).toEqual({ ok: true });
  const settle = () => new Promise((r) => { setImmediate(r); });
  // Another connection saved, or this one given to a bot.
  mocks.library(); await settle();
  mocks.get.mockReturnValue({ ...connector, scope: { kind: 'bots', botIds: ['bot-00000001'] }, updatedAt: 99 });
  mocks.library(); await settle();
  expect(mocks.close).not.toHaveBeenCalled();
  expect(await mocks.gateway.mock.calls[0][0].headers()).toEqual({ Authorization: 'Bearer do-not-expose' });
  mocks.access.mockImplementation(() => { throw new Error('Terminal access denied'); });
  mocks.library(); await settle();
  expect(mocks.close).toHaveBeenCalledTimes(1);
  mocks.access.mockReset();
  mocks.get.mockReturnValue(connector);
  expect(await invoke(event, connector.id, 'claude', 'daemon-test')).toEqual({ ok: true });
  mocks.get.mockReturnValue({ ...connector, tools: { mode: 'listed', allowed: ['read', 'write'] } });
  mocks.library();
  expect(mocks.close).toHaveBeenCalledTimes(2);
});
