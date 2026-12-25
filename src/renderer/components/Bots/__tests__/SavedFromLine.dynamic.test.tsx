// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFactoryBotPort } from '../../Room/factoryPorts';
import { SavedElsewhereList, SavedFromLine } from '../SavedFromLine';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key} ${JSON.stringify(vars)}` : key);
let host: HTMLDivElement;
let root: Root;
const api = { read: vi.fn(), set: vi.fn(), elsewhere: vi.fn() };
let changed: () => void = () => undefined;
beforeEach(() => {
  setFactoryBotPort({ subscribe: (fn: () => void) => { changed = fn; return () => undefined; } } as never);
  host = document.createElement('div');
  root = createRoot(host);
  (window as unknown as { electronAPI: unknown }).electronAPI = { factory: { savedFrom: api } };
});
afterEach(() => { act(() => root.unmount()); vi.resetAllMocks(); setFactoryBotPort(null); });
const show = async (texts: Array<string | undefined>) => { await act(async () => { root.render(<SavedFromLine botId="bot-1" texts={texts} t={t} />); }); };
const press = async () => { await act(async () => { host.querySelector('button')?.click(); }); };

describe('SavedFromLine', () => {
  it('names the folder, and one press ends it with a way back; a press that fails is said', async () => {
    api.read.mockResolvedValue({ ok: true, folders: ['~/Documents/Bills'] });
    await show(['Remind Acme', undefined]);
    expect(api.read).toHaveBeenCalledWith({ botId: 'bot-1', texts: ['Remind Acme'] });
    expect(host.textContent).toContain('bots.savedFrom.folder {"folders":"Bills"}');
    api.set.mockResolvedValueOnce({ ok: false });
    await press();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    api.set.mockResolvedValue({ ok: true });
    api.read.mockResolvedValue({ ok: true, folders: null });
    await press();
    expect(api.set).toHaveBeenLastCalledWith({ botId: 'bot-1', texts: ['Remind Acme'], private: false });
    expect(host.textContent).toContain('bots.savedFrom.done');
    api.read.mockResolvedValue({ ok: true, folders: ['~/Documents/Bills'] });
    await press();
    expect(api.set).toHaveBeenLastCalledWith({ botId: 'bot-1', texts: ['Remind Acme'], private: true });
    expect(host.textContent).toContain('bots.savedFrom.folder ');
    // Another line's press ended it: read again, and gone.
    api.read.mockResolvedValue({ ok: true, folders: null });
    await act(async () => { changed(); });
    expect(host.textContent).toBe('');
  });

  it('lists what else of a bot is from a folder; one pressed there keeps its Undo', async () => {
    const row = { kind: 'routine', title: 'Bills', texts: ['Bills', 'Look for the 82,000'] };
    api.elsewhere.mockResolvedValue([row]);
    api.read.mockResolvedValue({ ok: true, folders: ['~/Bills'] });
    await act(async () => { root.render(<SavedElsewhereList botId="bot-1" t={t} />); });
    expect(host.textContent).toContain('bots.savedFrom.kind.routine {"title":"Bills"}');
    api.set.mockResolvedValue({ ok: true });
    api.read.mockResolvedValue({ ok: true, folders: null });
    api.elsewhere.mockResolvedValue([]);
    await press();
    await act(async () => { changed(); });
    expect(host.querySelector('[data-saved-from-act="undo"]')).not.toBeNull();
  });

  it('shows what is not above it whole before the press, and marks what a reader would not see', async () => {
    api.read.mockResolvedValue({ ok: true, folders: ['~/Bills'] });
    api.set.mockResolvedValue({ ok: true });
    const act_ = () => host.querySelector<HTMLButtonElement>('[data-saved-from-act="not-private"]');
    const long = `${'a line\n'.repeat(9)}Acme owes 82,000`;
    const render = async (texts: string[], unseen: string[]) => { await act(async () => { root.render(<SavedFromLine botId="bot-1" texts={texts} unseen={unseen} t={t} />); }); };
    await render(['Bills', long], [long]);
    expect(act_()?.disabled).toBe(true);
    expect(host.querySelector('[data-saved-from-words]')?.textContent).toBe(long);
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-saved-from-open]')?.click(); });
    expect(act_()?.disabled).toBe(false);
    expect(host.querySelector('.line-clamp-3')).toBeNull();
    // A short one is open; one shown above is not repeated.
    await render(['Bills', 'wait for Kim'], ['wait for Kim']);
    expect([...host.querySelectorAll('[data-saved-from-words]')].map((x) => x.textContent)).toEqual(['wait for Kim']);
    expect(act_()?.disabled).toBe(false);
    expect(host.querySelector('[data-saved-from-hidden]')).toBeNull();
    await render(['tea\u200b at four'], []);
    expect(host.querySelector('[data-saved-from-words]')?.textContent).toBe('tea⟨U+200B⟩ at four');
    expect(host.querySelector('[data-saved-from-hidden]')?.textContent).toContain('"count":1');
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
