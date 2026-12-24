// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotBarState } from '../../../shared/botPages';
import BotPageBar from '../BotPageBar';

let root: Root;
let box: HTMLDivElement;
let tell: (state: BotBarState) => void;
const api = { ready: vi.fn(), act: vi.fn(), onState: (cb: typeof tell) => { tell = cb; return () => undefined; } };
const look = { theme: 'tint', words: { held: 'You have this page', handBack: 'Hand back', done: 'Done', cancel: 'Cancel', asks: '', ok: '', payment: '', outside: 'It ends here.' } };

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { botPageAPI: unknown }).botPageAPI = api;
  root = createRoot(box = document.createElement('div'));
  act(() => root.render(<BotPageBar />));
});
afterEach(() => { act(() => root.unmount()); });

it('makes the host stand out, whatever else the address says', () => {
  act(() => tell({ url: 'https://pay.example.com:8443/www.bank.com?x=1', look }));
  expect(box.querySelector('strong')?.textContent).toBe('pay.example.com:8443');
  expect(box.querySelector('[data-bot-page-address]')?.textContent).toBe('https://pay.example.com:8443/www.bank.com?x=1');
  expect(document.documentElement.getAttribute('data-theme')).toBe('tint');
});

it('shows a request as text with Done and Cancel, and none without one', () => {
  act(() => tell({ url: 'https://a.example/', look }));
  expect(box.querySelector('[data-bot-page-done]')).toBeNull();
  act(() => tell({ url: 'https://a.example/', look, request: { id: 'help-1', prompt: '<b>Pay</b> here' } }));
  expect(box.querySelector('.bot-page-prompt')?.textContent).toBe('<b>Pay</b> here');
  for (const what of ['done', 'cancel', 'hand-back']) act(() => box.querySelector<HTMLButtonElement>(`[data-bot-page-${what}]`)?.click());
  expect(api.act.mock.calls).toEqual([['done', 'help-1'], ['cancel', 'help-1'], ['handBack', 'help-1']]);
  act(() => tell({ url: 'about:blank', look }));
  expect(box.querySelector('.bot-page-path')?.textContent).toBe('about:blank');
});
