// @vitest-environment jsdom
// The folders the owner connected, on a bot's page.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotConnectedView } from '../../../../shared/botConnectedFolder';
import { useStore } from '../../../stores';
import { BotConnectedFolders, NewBotFolders, useNewBotFolders, type BotConnectedPort } from '../BotConnectedFolders';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const BOT = 'bot-0000000a';
const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key} ${Object.values(vars).join(' ')}` : key);
const Row = ({ label, children }: { label: string; children: React.ReactNode }) => <div data-row={label}>{children}</div>;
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
const $ = (sel: string) => host.querySelector(sel) as HTMLElement | null;
const click = (sel: string) => act(async () => $(sel)!.click());
const docs = { path: '/h/Documents', shown: '~/Documents', outside: false, noSearch: false, access: 'ask' as 'ask' | 'read' };
const downloads = { path: '/h/Downloads', shown: '~/Downloads', outside: true, noSearch: false, access: 'ask' as 'ask' | 'read' };
const view = (folders: Array<typeof docs>, over: object = {}): BotConnectedView => ({ ok: true, available: true, folders, ...over });
const show = (port: Partial<BotConnectedPort>) => act(async () => root.render(<BotConnectedFolders botId={BOT} t={t} Row={Row} port={{ list: async () => view([]), connect: vi.fn(), set: vi.fn(), disconnect: vi.fn(), ...port } as BotConnectedPort} />));

it('shows nothing for a bot that reads no folders', async () => {
  await show({ list: async () => view([], { available: false }) });
  expect(host.innerHTML).toBe('');
});

it('connects one, says why one is refused, and shows the switch that came on by itself', async () => {
  const connect = vi.fn(async () => ({ ok: false as const, error: 'That is on a network drive.' }) as BotConnectedView);
  await show({ connect });
  await click('[data-testid="bot-connected-add"]');
  expect($('[role="alert"]')?.textContent).toBe('That is on a network drive.');
  connect.mockResolvedValueOnce(view([downloads], { note: 'downloads' }));
  await click('[data-testid="bot-connected-add"]');
  expect($('[role="alert"]')).toBeNull();
  expect($('[data-bot-connected-folder]')?.textContent).toContain('~/Downloads');
  expect($('[data-testid="bot-connected-outside"]')?.getAttribute('aria-checked')).toBe('true');
  expect($('[role="status"]')?.textContent).toBe('bots.connected.note.downloads');
});

it('sets a switch of one folder and lets it go', async () => {
  const set = vi.fn(async () => view([{ ...docs, noSearch: true }]));
  const disconnect = vi.fn(async () => view([]));
  await show({ list: async () => view([docs]), set, disconnect });
  expect($('[data-bot-connected-switches]')).toBeNull();
  await click('[data-testid="bot-connected-rules"]');
  await click('[data-testid="bot-connected-noSearch"]');
  expect(set).toHaveBeenCalledWith({ botId: BOT, path: '/h/Documents', noSearch: true });
  expect($('[data-testid="bot-connected-noSearch"]')?.getAttribute('aria-checked')).toBe('true');
  await click('[data-testid="bot-connected-access"] [role="radio"]');
  expect(set).toHaveBeenLastCalledWith({ botId: BOT, path: '/h/Documents', access: 'read' });
  await click('[data-testid="bot-connected-disconnect"]');
  expect(disconnect).toHaveBeenCalledWith({ botId: BOT, path: '/h/Documents' });
  expect($('[data-bot-connected-folder]')).toBeNull();
});

it('opens the form for new files with this bot and folder, after a page with unsaved settings was asked', async () => {
  useStore.setState({ appRoute: 'bots', schedulesNewFiles: null, botsLeaveGuard: () => true });
  await show({ list: async () => view([docs, downloads]) });
  await click('[data-bot-connected-folder="/h/Downloads"] [data-testid="bot-connected-new-files"]');
  expect([useStore.getState().appRoute, useStore.getState().schedulesNewFiles]).toEqual(['bots', null]);
  useStore.setState({ botsLeaveGuard: null });
  await click('[data-bot-connected-folder="/h/Downloads"] [data-testid="bot-connected-new-files"]');
  expect([useStore.getState().appRoute, useStore.getState().schedulesNewFiles]).toEqual(['schedules', { botId: BOT, folder: '/h/Downloads' }]);
  useStore.setState({ schedulesNewFiles: null });
});

it('says when a change is in force but could not be saved', async () => {
  const disconnect = vi.fn(async () => view([], { unsaved: true }));
  const set = vi.fn(async () => view([{ ...docs, noSearch: true }], { unsaved: true }));
  await show({ list: async () => view([docs]), set, disconnect });
  await click('[data-testid="bot-connected-rules"]');
  await click('[data-testid="bot-connected-noSearch"]');
  expect($('[data-testid="bot-connected-noSearch"]')?.getAttribute('aria-checked')).toBe('true');
  expect($('[role="alert"]')?.textContent).toBe('bots.connected.unsaved.changed');
  await click('[data-testid="bot-connected-disconnect"]');
  expect($('[data-bot-connected-folder]')).toBeNull();
  expect($('[role="alert"]')?.textContent).toBe('bots.connected.unsaved.disconnected');
});

it('a new-bot form keeps what was picked, and connects it to the bot once it is made', async () => {
  const pick = vi.fn(async (req: { tokens: string[] }) => ({ ok: true as const, folder: { token: `t${req.tokens.length}`, path: `/h/f${req.tokens.length}`, shown: `~/f${req.tokens.length}` } }));
  const attach = vi.fn(async (_req: { botId: string; tokens: string[] }): Promise<BotConnectedView> => ({ ok: false, error: '~/f1: no' }));
  let state: ReturnType<typeof useNewBotFolders> | null = null;
  const port = { pick, attach } as unknown as BotConnectedPort;
  const Form = () => { state = useNewBotFolders(t, port); return <NewBotFolders state={state} t={t} />; };
  await act(async () => root.render(<Form />));
  expect(await state!.attach(BOT)).toBeNull();
  await click('[data-testid="new-bot-folder-add"]');
  await click('[data-testid="new-bot-folder-add"]');
  expect(pick).toHaveBeenLastCalledWith({ tokens: ['t0'] });
  await click('[data-new-bot-folder="/h/f0"] [data-testid="new-bot-folder-remove"]');
  expect(host.textContent).not.toContain('~/f0');
  expect(await state!.attach(BOT)).toBe('~/f1: no');
  expect(attach).toHaveBeenCalledWith({ botId: BOT, tokens: ['t1'] });
  // One main no longer knows is named by the form.
  attach.mockResolvedValueOnce({ ok: false, error: '', lost: ['t1'] });
  expect(await state!.attach(BOT)).toContain('~/f1');
});
