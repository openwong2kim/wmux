// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PushRelayChange, PushRelayStatus, PushTestAnswer } from '../../../../shared/pushRelay';
import { en } from '../../../i18n/locales/en';
import { PushRelaySection } from '../PushRelaySection';

const MINE = 'https://mine.example';
const NONE: PushRelayStatus = { off: 'no-relay', source: null, relayUrl: null, on: true, killSwitch: false };
const SET: PushRelayStatus = { off: null, source: 'settings', relayUrl: MINE, on: true, killSwitch: false };
const words = en as Record<string, string>;
const say = (key: string): string => words[`settings.push.${key}`];

let container: HTMLDivElement;
let root: Root;
const api = {
  status: vi.fn<() => Promise<PushRelayStatus | 'older-daemon'>>(),
  save: vi.fn<(url: string, secret?: string) => Promise<PushRelayChange>>(),
  setOn: vi.fn<(on: boolean) => Promise<PushRelayChange>>(),
  remove: vi.fn<() => Promise<PushRelayChange>>(),
  test: vi.fn<() => Promise<PushTestAnswer>>(),
};
const openExternal = vi.fn(async () => undefined);

const at = <E extends HTMLElement>(id: string): E | null => document.querySelector<E>(`[data-testid="push-relay${id ? `-${id}` : ''}"]`);
const click = async (id: string): Promise<void> => { await act(async () => { at(id)!.click(); }); };
const type = async (id: string, value: string): Promise<void> => {
  await act(async () => {
    const input = at<HTMLInputElement>(id)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const show = async (status: PushRelayStatus | 'older-daemon' | Error): Promise<void> => {
  if (status instanceof Error) api.status.mockRejectedValue(status);
  else api.status.mockResolvedValue(status);
  await act(async () => root.render(<PushRelaySection />));
};

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  openExternal.mockClear();
  Object.assign(window, { electronAPI: { pushRelay: api, shell: { openExternal } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('Settings › Remote & phone › Phone notifications', () => {
  it('★ without a relay it is one quiet row, and who a relay reaches is said in the dialog only', async () => {
    await show(NONE);
    expect(container.textContent).toBe([say('title'), say('none'), say('steps'), say('enter')].join(''));
    await click('steps');
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/docs\/how-to\/notify-a-locked-iphone\.md$/));
    await click('edit');
    expect(document.body.textContent).toContain(say('dialogDesc'));
  });

  it('saves the address and the secret, closes, and shows the secret nowhere', async () => {
    await show(NONE);
    await click('edit');
    expect(at<HTMLButtonElement>('save')!.disabled).toBe(true);
    await type('url', ` ${MINE} `);
    expect(at<HTMLButtonElement>('save')!.disabled).toBe(true);
    await type('secret', 'my-secret');
    expect(at<HTMLInputElement>('secret')!.type).toBe('password');
    api.save.mockResolvedValue({ ok: true, status: SET });
    await click('save');
    expect(api.save).toHaveBeenCalledExactlyOnceWith(MINE, 'my-secret');
    expect(at('save')).toBeNull();
    expect(container.textContent).toContain(MINE);
    await click('edit');
    expect(at<HTMLInputElement>('secret')!.value).toBe('');
    expect(document.documentElement.outerHTML).not.toContain('my-secret');
  });

  it('★ another address asks for its secret again; the same one keeps it', async () => {
    await show(SET);
    await click('edit');
    expect(at('save')!.closest('[role="dialog"]')!.textContent).toContain(say('secretKept'));
    expect(at<HTMLButtonElement>('save')!.disabled).toBe(false);
    await type('url', 'https://other.example');
    expect(at('save')!.closest('[role="dialog"]')!.textContent).toContain(say('secretAgain'));
    expect(at<HTMLButtonElement>('save')!.disabled).toBe(true);
    await type('url', `${MINE}/`);
    api.save.mockResolvedValue({ ok: false, reason: 'secret-needed' });
    await click('save');
    expect(api.save).toHaveBeenCalledExactlyOnceWith(`${MINE}/`, undefined);
    // The daemon's word goes: the dialog stays, with the reason.
    expect(at('refused')!.textContent).toBe(say('refused.secret-needed'));
  });

  it('a relay from the environment can be switched off or replaced, not removed', async () => {
    await show({ off: null, source: 'environment', relayUrl: 'https://env.example', on: true, killSwitch: false });
    expect(container.textContent).toContain(say('fromEnvironment').replace('{url}', 'https://env.example'));
    expect(at('remove')).toBeNull();
    await click('edit');
    expect(at<HTMLInputElement>('url')!.value).toBe('');
  });

  it('switched off, or off by WMUX_PUSH=0, sends no test', async () => {
    await show(SET);
    api.setOn.mockResolvedValue({ ok: true, status: { ...SET, off: 'switched-off', on: false } });
    await click('switch');
    expect(api.setOn).toHaveBeenCalledExactlyOnceWith(false);
    expect(at<HTMLButtonElement>('test')!.disabled).toBe(true);
    await act(async () => root.render(null));
    await show({ ...SET, killSwitch: true });
    expect(at<HTMLButtonElement>('switch')!.disabled).toBe(true);
    expect(at('switch')!.getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toContain(say('killSwitch'));
    expect(at<HTMLButtonElement>('test')!.disabled).toBe(true);
  });

  it('a change that failed says so and keeps the old state', async () => {
    await show(SET);
    api.setOn.mockResolvedValueOnce({ ok: false, reason: 'not-saved' });
    await click('switch');
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(say('refused.not-saved'));
    expect(at('switch')!.getAttribute('aria-checked')).toBe('true');
    api.setOn.mockRejectedValueOnce(new Error('ipc down'));
    await click('switch');
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(say('refused.unreachable'));
  });

  it('the test has a line per iPhone, and says when none is registered or nothing answers', async () => {
    await show(SET);
    api.test.mockResolvedValueOnce({
      at: Date.now(),
      results: [
        { deviceId: 'a', name: 'Mina', result: 'delivered' },
        { deviceId: 'b', name: 'Joon', result: 'failed', status: 401, stage: 'relay', reason: 'unauthorized' },
      ],
    });
    await click('test');
    const lines = [...at('results')!.querySelectorAll<HTMLElement>('[data-push-test]')];
    expect(lines.map((l) => [l.dataset.pushTest, l.dataset.tone])).toEqual([['settings.push.test.sent', 'muted'], ['settings.push.test.wrongSecret', 'danger']]);
    expect(lines[1].textContent).toBe(`Joon: ${say('test.wrongSecret')}`);
    api.test.mockResolvedValueOnce({ at: Date.now(), results: [] });
    await click('test');
    expect(at('results')!.textContent).toBe(say('test.noPhone'));
    api.test.mockRejectedValueOnce(new Error('timeout'));
    await click('test');
    expect(at('results')!.textContent).toBe(say('unreachable'));
  });

  it('a saved relay that cannot be read can be entered anew or removed', async () => {
    await show({ off: 'unreadable', source: null, relayUrl: null, on: false, killSwitch: false });
    expect(container.textContent).toContain(say('unreadable'));
    await click('remove');
    api.remove.mockResolvedValue({ ok: true, status: NONE });
    await click('remove-confirm');
    expect(at('remove-confirm')).toBeNull();
    expect(container.textContent).toContain(say('none'));
  });

  it('says that the background service does not answer, and looks again', async () => {
    await show(new Error('not connected'));
    expect(container.textContent).toContain(say('unreachable'));
    api.status.mockResolvedValue(SET);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(container.textContent).toContain(MINE);
  });

  it('★ a read that fails while the dialog is open leaves it, and what was typed', async () => {
    await show(NONE);
    await click('edit');
    await type('url', MINE);
    await type('secret', 'half');
    api.status.mockRejectedValue(new Error('RPC timeout'));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(at<HTMLInputElement>('url')!.value).toBe(MINE);
    expect(at<HTMLInputElement>('secret')!.value).toBe('half');
  });

  it('★ an answer to a test of the relay before the change is not shown', async () => {
    await show(SET);
    let answer: (a: PushTestAnswer) => void = () => undefined;
    api.test.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    await click('test');
    expect(at<HTMLButtonElement>('test')!.disabled).toBe(true);
    api.save.mockResolvedValue({ ok: true, status: { ...SET, relayUrl: 'https://other.example' } });
    await click('edit');
    await type('url', 'https://other.example');
    await type('secret', 'other');
    await click('save');
    await act(async () => { answer({ at: Date.now(), results: [{ deviceId: 'a', name: 'Mina', result: 'failed', status: null }] }); });
    expect(at('results')!.textContent).toBe('');
    expect(at<HTMLButtonElement>('test')!.disabled).toBe(false);
  });

  it('WMUX_PUSH=0 is said before anybody enters a relay, and an older service is named', async () => {
    await show({ ...NONE, killSwitch: true });
    expect(container.textContent).toContain(say('killSwitch'));
    await act(async () => root.render(null));
    await show('older-daemon');
    expect(container.textContent).toContain(say('olderService'));
  });
});
