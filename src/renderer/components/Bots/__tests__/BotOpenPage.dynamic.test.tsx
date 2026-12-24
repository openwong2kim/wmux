// @vitest-environment jsdom
// Open the page: from a bot's chat or Needs you the worker's page in its window.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const open = vi.fn(async () => ({ ok: true }));
(window as unknown as { electronAPI: unknown }).electronAPI = { browser: { botPages: { open } } };
import { BotOpenPageRow } from '../BotOpenPage';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.body.appendChild(document.createElement('div'));
const root = createRoot(host);
afterEach(() => act(() => root.render(null)));

it('says what is asked, whole, and opens that page', () => {
  act(() => root.render(<BotOpenPageRow className="" t={(k) => k} worker={{ name: 'Book the room', summary: 'Pay here yourself', pageSurfaceId: 'tab-1' }} />));
  expect(host.textContent).toContain('Pay here yourself');
  act(() => host.querySelector<HTMLButtonElement>('[data-testid="bots-open-page"]')!.click());
  expect(open).toHaveBeenCalledExactlyOnceWith('tab-1', expect.objectContaining({ words: expect.objectContaining({ payment: 'browser.help.payment' }) }));
  act(() => root.render(<BotOpenPageRow className="" t={(k) => k} worker={{ name: 'x' }} />));
  expect(host.innerHTML).toBe('');
});
