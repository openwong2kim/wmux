// The digest's two calls answer the main window only, and take nothing that is
// not an answer.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sender = vi.hoisted(() => ({ allowed: true }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false, on: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() }, BrowserWindow: class {} }));
vi.mock('../../../ipc/mainWindowSender', () => ({ isMainWindowSender: () => sender.allowed }));

import { ipcMain } from 'electron';
import { MEMORY_DIGEST_IPC } from '../../../../shared/botMemoryDigest';
import { registerMemoryIpc } from '../memory.rpc';

const read = vi.fn(() => ({ ok: true as const, at: null, lines: [] }));
const answer = vi.fn(() => ({ ok: true as const, saved: 1, left: [] }));
let digest: { read: typeof read; answer: typeof answer } | null = { read, answer };

function call(channel: string, req?: unknown): Promise<unknown> {
  const h = vi.mocked(ipcMain.handle).mock.calls.find(([c]) => c === channel)?.[1];
  return Promise.resolve(h!({} as never, req));
}
beforeEach(() => {
  vi.clearAllMocks();
  sender.allowed = true;
  digest = { read, answer };
  registerMemoryIpc(() => null, { wmuxDir: () => '/nowhere', emit: vi.fn(), digest: () => digest });
});

describe('digest IPC', () => {
  it('refuses any other window, and says when it is not running', async () => {
    sender.allowed = false;
    expect(await call(MEMORY_DIGEST_IPC.read)).toMatchObject({ ok: false });
    expect(await call(MEMORY_DIGEST_IPC.answer, { at: 1, lines: [] })).toMatchObject({ ok: false });
    expect(read).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
    sender.allowed = true;
    digest = null;
    expect(await call(MEMORY_DIGEST_IPC.read)).toMatchObject({ ok: false });
  });

  it('passes an answer on, and nothing else', async () => {
    expect(await call(MEMORY_DIGEST_IPC.answer, { at: 1, lines: [{ id: '1', text: 'A', more: 1 }] })).toEqual({ ok: true, saved: 1, left: [] });
    expect(answer).toHaveBeenCalledWith({ at: 1, lines: [{ id: '1', text: 'A' }] });
    answer.mockClear();
    for (const bad of [undefined, {}, { at: '1', lines: [] }, { at: 1, lines: {} }, { at: 1, lines: [{}] }, { at: 1, lines: [{ id: '1', text: 2 }] }, { at: 1, lines: Array(6).fill({ id: '1' }) }, { at: 1, lines: [{ id: '1', text: 'x'.repeat(20_001) }] }]) {
      expect(await call(MEMORY_DIGEST_IPC.answer, bad)).toMatchObject({ ok: false });
    }
    expect(answer).not.toHaveBeenCalled();
  });
});
