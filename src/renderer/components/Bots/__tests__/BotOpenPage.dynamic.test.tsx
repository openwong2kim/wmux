// @vitest-environment jsdom
// Open the page: from a bot's chat or Needs you straight to the worker's tab.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const focus = vi.hoisted(() => vi.fn());
vi.mock('../../../hooks/useNotificationListener', () => ({ focusNotificationTarget: focus }));
import { BotOpenPageRow } from '../BotOpenPage';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.body.appendChild(document.createElement('div'));
const root = createRoot(host);
afterEach(() => act(() => root.render(null)));

it('says what is asked, whole, and opens that tab on Workspaces', () => {
  act(() => root.render(<BotOpenPageRow className="" t={(k) => k} worker={{ workspaceId: 'ws-1', name: 'Book the room', summary: 'Pay here yourself', pageSurfaceId: 'tab-1' }} />));
  expect(host.textContent).toContain('Pay here yourself');
  act(() => host.querySelector<HTMLButtonElement>('[data-testid="bots-open-page"]')!.click());
  expect(focus).toHaveBeenCalledWith(expect.any(Function), { workspaceId: 'ws-1', surfaceId: 'tab-1' }, { reveal: true });
  act(() => root.render(<BotOpenPageRow className="" t={(k) => k} worker={{ workspaceId: 'ws-1', name: 'x' }} />));
  expect(host.innerHTML).toBe('');
});
