// @vitest-environment jsdom
// Who can ask, for a bot without a repository: the mode and one line, no field
// to add anyone to, and an earlier list still to be removed.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotProfile } from '../../../../shared/bot';
import type { BotAskers as BotAskersValue } from '../../../../shared/botAskers';
import { BotAskers } from '../BotAskers';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string) => key;
const REPO = { repoKey: 'github.com/acme/app', repoPath: '/src/app' };
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const render = async (repo: BotProfile['repo'], value: BotAskersValue, onChange = vi.fn()) => {
  const bot = { id: 'bot-0000000a', name: 'Desk', engine: { kind: 'claude-sdk' }, ...(repo ? { repo } : {}) } as BotProfile;
  await act(async () => root.render(<BotAskers bot={bot} value={value} onChange={onChange} trusted={['alice']} t={t} handle={repo ? { kind: 'handle', handle: 'desk' } : { kind: 'none', reason: 'no-repo' }} />));
  return onChange;
};
const has = (sel: string) => host.querySelector(sel) !== null;

it('without a repository: the mode, one line, and an earlier list with Remove', async () => {
  await render(undefined, { mode: 'everyone-trusted' });
  expect(host.querySelector('[data-bot-askers-no-repo]')?.textContent).toBe('botsPage.askers.noRepo');
  for (const sel of ['[data-testid="bot-askers-add-input"]', '[data-bot-askers-handle]', '[data-bot-askers-help]', '[data-bot-askers-notes]']) expect(has(sel), sel).toBe(false);
  expect(has('[data-testid="bot-askers-mode"]')).toBe(true);
  const onChange = await render(undefined, { mode: 'these', people: [{ identity: 'github.com/bob', repoKey: REPO.repoKey, at: 1 }] } as unknown as BotAskersValue);
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="bot-asker-remove"]')!.click());
  expect(onChange).toHaveBeenCalled();
});

it('with one: everything as before', async () => {
  await render(REPO, { mode: 'everyone-trusted' });
  expect(has('[data-bot-askers-no-repo]')).toBe(false);
  for (const sel of ['[data-testid="bot-askers-add-input"]', '[data-bot-askers-handle="desk"]', '[data-bot-askers-help]', '[data-bot-askers-notes]']) expect(has(sel), sel).toBe(true);
});
