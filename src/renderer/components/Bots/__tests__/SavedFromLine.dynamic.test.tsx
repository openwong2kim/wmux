// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SavedFromLine } from '../SavedFromLine';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key} ${JSON.stringify(vars)}` : key);
let host: HTMLDivElement;
let root: Root;
const api = { read: vi.fn(), notPrivate: vi.fn(), undo: vi.fn() };
beforeEach(() => {
  host = document.createElement('div');
  root = createRoot(host);
  (window as unknown as { electronAPI: unknown }).electronAPI = { factory: { savedFrom: api } };
});
afterEach(() => { act(() => root.unmount()); vi.resetAllMocks(); });
const show = async (texts: Array<string | undefined>) => { await act(async () => { root.render(<SavedFromLine botId="bot-1" texts={texts} t={t} />); }); };
const press = async () => { await act(async () => { host.querySelector('button')?.click(); }); };

describe('SavedFromLine', () => {
  it('names the folder, and one press ends it with a way back; a press that fails is said', async () => {
    api.read.mockResolvedValue({ ok: true, folders: ['~/Documents/Bills'] });
    await show(['Remind Acme', undefined]);
    expect(api.read).toHaveBeenCalledWith({ botId: 'bot-1', texts: ['Remind Acme'] });
    expect(host.textContent).toContain('bots.savedFrom.folder {"folders":"Bills"}');
    api.notPrivate.mockResolvedValueOnce({ ok: false });
    await press();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    api.notPrivate.mockResolvedValue({ ok: true, undo: 'p-1' });
    await press();
    expect(host.textContent).toContain('bots.savedFrom.done');
    api.undo.mockResolvedValue({ ok: true });
    await press();
    expect(api.undo).toHaveBeenCalledWith({ botId: 'bot-1', undo: 'p-1' });
    expect(host.textContent).toContain('bots.savedFrom.folder ');
  });

  it('shows nothing under any other words, and says so when the folder is not known', async () => {
    api.read.mockResolvedValue({ ok: true, folders: null });
    await show(['tea at four']);
    expect(host.textContent).toBe('');
    api.read.mockResolvedValue({ ok: true, folders: [] });
    await show(['x']);
    expect(host.textContent).toContain('bots.savedFrom.unknown');
  });
});
