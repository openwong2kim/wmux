import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => { handlers.set(channel, fn); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  },
}));
let saved = { keepBackgroundProcesses: false };
vi.mock('../../../shared/paneCloseSettings', () => ({
  readPaneCloseSettings: () => ({ ...saved }),
  writePaneCloseSettings: (s: { keepBackgroundProcesses: boolean }) => { saved = { ...s }; },
}));

import { IPC } from '../../../shared/constants';
import { pushPaneCloseSetting, registerPaneCloseHandlers } from '../handlers/paneClose.handler';

describe('pane close setting (main)', () => {
  beforeEach(() => { handlers.clear(); saved = { keepBackgroundProcesses: false }; });

  it('saves a change and pushes it to the daemon', async () => {
    const rpc = vi.fn(async () => ({ ok: true }));
    registerPaneCloseHandlers({ rpc });
    const result = await handlers.get(IPC.PANE_CLOSE_SETTINGS_SET)!({}, { keepBackgroundProcesses: true });
    expect(result).toEqual({ keepBackgroundProcesses: true });
    expect(saved).toEqual({ keepBackgroundProcesses: true });
    expect(rpc).toHaveBeenCalledWith('daemon.paneClose.set', { keepBackgroundProcesses: true });
    expect(await handlers.get(IPC.PANE_CLOSE_SETTINGS_GET)!({})).toEqual({ keepBackgroundProcesses: true });
  });

  it('with no daemon, the panes this process runs get the setting at start and on each change', async () => {
    saved = { keepBackgroundProcesses: true };
    const local = { setKeep: vi.fn(), disarm: vi.fn() };
    const make = vi.fn(() => local);
    registerPaneCloseHandlers(undefined, make);
    expect(local.setKeep).toHaveBeenLastCalledWith(true);
    await handlers.get(IPC.PANE_CLOSE_SETTINGS_SET)!({}, { keepBackgroundProcesses: false });
    expect(local.setKeep).toHaveBeenLastCalledWith(false);
    // With a daemon, the daemon holds it instead.
    registerPaneCloseHandlers({ rpc: vi.fn(async () => ({ ok: true })) }, make);
    expect(make).toHaveBeenCalledOnce();
  });

  it('the connect push sends the saved value, and a daemon without the method does not fail it', async () => {
    saved = { keepBackgroundProcesses: true };
    const rpc = vi.fn(async () => { throw new Error('unknown method'); });
    await expect(pushPaneCloseSetting({ rpc })).resolves.toBeUndefined();
    expect(rpc).toHaveBeenCalledWith('daemon.paneClose.set', { keepBackgroundProcesses: true });
  });
});

describe('app quit is not a close', () => {
  it('the before-quit handler sends no session destroy (the daemon keeps the panes)', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const source = readFileSync(path.join(__dirname, '../../index.ts'), 'utf8');
    const at = source.indexOf("app.on('before-quit', async (e) => {");
    expect(at).toBeGreaterThan(-1);
    const next = source.indexOf('\napp.on(', at + 1);
    const region = source.slice(at, next === -1 ? undefined : next);
    expect(region).not.toMatch(/destroySession|pty\.dispose|PTY_DISPOSE/);
  });
});
