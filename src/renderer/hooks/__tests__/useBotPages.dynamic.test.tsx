// @vitest-environment jsdom
// The window keeps bots' tabs and tells main, which makes their pages.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotPageState } from '../../../shared/botPages';
import { createLeafPane, type Workspace } from '../../../shared/types';
import { useStore } from '../../stores';
import { BROWSER_NAVIGATE_EVENT } from '../../utils/browserPane';
import { botTabsOf, useBotPages } from '../useBotPages';

const BOT = 'persist:wmux-bot-0000beef';
const tab = (id: string, browserPartition: string, browserUrl = 'https://example.com/') => ({ id, title: '', surfaceType: 'browser', ptyId: '', shell: '', cwd: '', browserPartition, browserUrl });
const workspace = (id: string, shown: unknown[], stashed: unknown[] = []): Workspace => {
  const root = { ...createLeafPane(), surfaces: shown };
  return { id, name: id, rootPane: root, activePaneId: root.id, stashedPanes: stashed.length ? [{ pane: { ...createLeafPane(), surfaces: stashed }, stashedAt: 1 }] : [] } as unknown as Workspace;
};

let root: Root;
let changed: (state: BotPageState) => void;
const api = { sync: vi.fn(async () => undefined), navigate: vi.fn(async () => undefined), onChanged: vi.fn((cb: typeof changed) => { changed = cb; return () => undefined; }) };
const Bridge = ({ loaded }: { loaded: boolean }) => { useBotPages(loaded); return null; };

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { electronAPI: unknown }).electronAPI = { browser: { botPages: api } };
  useStore.setState({ workspaces: [workspace('ws', [tab('mine', 'persist:wmux-default'), tab('bot', BOT)])] });
  root = createRoot(document.createElement('div'));
  act(() => root.render(<Bridge loaded />));
});
afterEach(() => { act(() => root.unmount()); });

describe('useBotPages', () => {
  it('finds bots\' tabs in every workspace, in stashed panes too, and no other tab', () => {
    const all = [workspace('a', [tab('mine', 'persist:wmux-default'), tab('b1', BOT)]), workspace('b', [], [tab('b2', BOT)])];
    expect(botTabsOf(all).map((t) => [t.surfaceId, t.workspaceId])).toEqual([['b1', 'a'], ['b2', 'b']]);
  });

  it('tells main of the tabs at the start and when they change, not at every change', () => {
    expect(api.sync).toHaveBeenCalledExactlyOnceWith([{ surfaceId: 'bot', workspaceId: 'ws', partition: BOT, url: 'https://example.com/' }]);
    act(() => useStore.setState((s) => ({ workspaces: s.workspaces.map((w) => ({ ...w, name: 'renamed' })) })));
    expect(api.sync).toHaveBeenCalledOnce();
    act(() => useStore.setState({ workspaces: [workspace('ws', [tab('mine', 'persist:wmux-default')])] }));
    expect(api.sync).toHaveBeenLastCalledWith([]);
  });

  it('says nothing until the saved session is back', () => {
    act(() => root.unmount());
    api.sync.mockClear();
    root = createRoot(document.createElement('div'));
    act(() => root.render(<Bridge loaded={false} />));
    act(() => useStore.setState({ workspaces: [workspace('ws', [])] }));
    expect(api.sync).not.toHaveBeenCalled();
    act(() => { useStore.setState({ workspaces: [workspace('ws', [tab('bot', BOT)])] }); });
    act(() => root.render(<Bridge loaded />));
    expect(api.sync).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ surfaceId: 'bot' })]);
  });

  it('stores where a page went, and passes on a new address for a bot\'s tab only', () => {
    act(() => changed({ surfaceId: 'bot', url: 'https://example.com/next' }));
    expect(botTabsOf(useStore.getState().workspaces)[0].url).toBe('https://example.com/next');
    for (const surfaceId of ['bot', 'mine']) document.dispatchEvent(new CustomEvent(BROWSER_NAVIGATE_EVENT, { detail: { surfaceId, url: 'https://example.org/' } }));
    expect(api.navigate).toHaveBeenCalledExactlyOnceWith('bot', 'https://example.org/');
  });
});
