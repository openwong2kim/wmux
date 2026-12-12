// The fan-out settings are changed from the main window only: every SET this
// file registers goes through mainWindowOnly, which refuses any other sender
// before the setter runs.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { MAIN_WINDOW_ONLY_ERROR, mainWindowOnly } from '../fanout.handler';

function fakeWindow() {
  const mainFrame = {};
  const webContents = { mainFrame };
  return { win: { isDestroyed: () => false, webContents } as unknown as BrowserWindow, webContents, mainFrame };
}

describe('mainWindowOnly', () => {
  it('runs the setter for the main window\'s own top frame only', async () => {
    const { win, webContents, mainFrame } = fakeWindow();
    const set = vi.fn(async (_e: unknown, v: unknown) => v);
    const guarded = mainWindowOnly(() => win, set);
    const as = (e: object) => e as unknown as Electron.IpcMainInvokeEvent;
    await expect(guarded(as({ sender: {}, senderFrame: {} }), 3)).rejects.toThrow(MAIN_WINDOW_ONLY_ERROR);
    await expect(guarded(as({ sender: webContents, senderFrame: {} }), 3)).rejects.toThrow(MAIN_WINDOW_ONLY_ERROR);
    await expect(mainWindowOnly(() => null, set)(as({ sender: webContents, senderFrame: mainFrame }), 3)).rejects.toThrow(MAIN_WINDOW_ONLY_ERROR);
    await expect(mainWindowOnly(undefined, set)(as({ sender: webContents, senderFrame: mainFrame }), 3)).rejects.toThrow(MAIN_WINDOW_ONLY_ERROR);
    expect(set).not.toHaveBeenCalled();
    await expect(guarded(as({ sender: webContents, senderFrame: mainFrame }), 3)).resolves.toBe(3);
    expect(set).toHaveBeenCalledTimes(1);
  });
});

describe('the fan-out settings handlers', () => {
  it('wrap every SET they register in mainWindowOnly', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'fanout.handler.ts'), 'utf8');
    const sets = [...src.matchAll(/wrapHandler\(IPC\.(\w+_SET),\s*([^\n]*)/g)];
    expect(sets.length).toBeGreaterThanOrEqual(13);
    const unguarded = sets
      .filter(([, , rest]) => !rest.startsWith('mainWindowOnly(getWindow,'))
      // The task supervisor's SET checks the sender itself (setTaskSupervisorFromIpc).
      .filter(([, name]) => name !== 'A2A_TASK_SUPERVISOR_SET')
      .map(([, name]) => name);
    expect(unguarded).toEqual([]);
  });
});
