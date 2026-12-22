// Saving the bots' Claude API key: main tries it first, so a key the API
// refuses never replaces one that works.
import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => '/tmp' }, dialog: {}, ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, nativeImage: {}, safeStorage: {} }));

import { factoryClaudeAuthHandlers } from '../factory.handler';
import type { ClaudeApiKeyCheck, ClaudeApiKeyStore } from '../../../factory/claudeApiKey';

const KEY = 'sk-test-0123456789abcdef';
const win = { webContents: { id: 1, mainFrame: { url: 'app://x' } }, isDestroyed: () => false };
const e = { sender: win.webContents, senderFrame: win.webContents.mainFrame };

function handlers(answer: ClaudeApiKeyCheck, vetted: ReturnType<ClaudeApiKeyStore['vet']> = { ok: true, key: KEY }) {
  const set = vi.fn(() => ({ ok: true as const, status: { set: true, last4: 'cdef' } }));
  const check = vi.fn(async () => answer);
  const h = factoryClaudeAuthHandlers(() => win as never, () => ({ vet: () => vetted, set }) as unknown as ClaudeApiKeyStore, check);
  return { h, set, check };
}

describe('factoryClaudeAuthHandlers.setKey', () => {
  it('a refused key is not saved, and the answer does not carry it', async () => {
    const { h, set, check } = handlers({ ok: false, code: 'invalid_key', status: 401 });
    const r = await h.setKey(e, { key: KEY });
    expect(check).toHaveBeenCalledWith(KEY);
    expect(r).toMatchObject({ ok: false, code: 'refused', status: 401 });
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(set).not.toHaveBeenCalled();
  });

  it('a key that works, or that the API gave no answer on, is saved with what the check said', async () => {
    for (const answer of [{ ok: true }, { ok: false, code: 'network' }, { ok: false, code: 'error', status: 529 }] as ClaudeApiKeyCheck[]) {
      const { h, set } = handlers(answer);
      expect(await h.setKey(e, { key: KEY })).toMatchObject({ ok: true, checked: answer });
      expect(set).toHaveBeenCalledWith(KEY);
    }
  });

  it('a key that could not be saved, or another sender\'s, is never sent to the API', async () => {
    const malformed = handlers({ ok: true }, { ok: false, code: 'invalid_key', message: 'x' });
    expect(await malformed.h.setKey(e, { key: 'x' })).toMatchObject({ ok: false, code: 'invalid_key' });
    const other = handlers({ ok: true });
    expect(await other.h.setKey({ sender: {} }, { key: KEY })).toMatchObject({ ok: false, code: 'operator_only' });
    for (const p of [malformed, other]) {
      expect(p.check).not.toHaveBeenCalled();
      expect(p.set).not.toHaveBeenCalled();
    }
  });
});
