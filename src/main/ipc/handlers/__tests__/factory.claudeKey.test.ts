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
    for (const answer of [{ ok: true }, { ok: false, code: 'network' }, { ok: false, code: 'error', status: 529 }, { ok: false, code: 'invalid_key', status: 403 }] as ClaudeApiKeyCheck[]) {
      const { h, set } = handlers(answer);
      expect(await h.setKey(e, { key: KEY })).toMatchObject({ ok: true, checked: answer });
      expect(set).toHaveBeenCalledWith(KEY);
    }
  });

  it('a save still waiting for its check changes nothing once a later save or a removal came', async () => {
    for (const later of ['save', 'remove'] as const) {
      const answers: Array<(a: ClaudeApiKeyCheck) => void> = [];
      const kept: string[] = [];
      const store = {
        vet: (key: string) => ({ ok: true, key }),
        set: (key: string) => { kept.push(key); return { ok: true, status: { set: true } }; },
        remove: () => { kept.push('removed'); return true; },
        status: () => ({ set: false }),
      };
      const h = factoryClaudeAuthHandlers(() => win as never, () => store as unknown as ClaudeApiKeyStore, () => new Promise((r) => { answers.push(r); }));
      const slow = h.setKey(e, { key: 'first' });
      const next = later === 'save' ? h.setKey(e, { key: 'second' }) : h.removeKey(e);
      answers[1]?.({ ok: true });
      expect(await next).toMatchObject({ ok: true });
      answers[0]({ ok: false, code: 'network' });
      expect(await slow).toMatchObject({ ok: false, code: 'error' });
      expect(kept).toEqual([later === 'save' ? 'second' : 'removed']);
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
