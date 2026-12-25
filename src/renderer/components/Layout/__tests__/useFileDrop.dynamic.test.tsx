// @vitest-environment jsdom
// @wmux-lane unit
// The Windows platform here is a value the page is given; nothing reaches the OS.
//
// A file dragged in from Finder or Explorer goes to the pane it is dropped on,
// by what that pane shows, and that pane is the one marked meanwhile. A drop
// beside every pane goes to the focused one.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const h = vi.hoisted(() => ({
  bots: vi.fn(), notice: vi.fn(), focused: [] as string[],
}));
vi.mock('../../Bots/BotsPhotos', () => ({ deliverBotsDrop: h.bots }));
vi.mock('../../../hooks/useTerminal', () => ({
  terminalRegistry: { get: (id: string) => ({ focus: () => { h.focused.push(id); } }) },
}));
vi.mock('../../Remote/mirrorFileSend', async (original) => ({
  ...await original<typeof import('../../Remote/mirrorFileSend')>(),
  showRemoteSendNotice: h.notice,
}));

import type { Pane, PaneLeaf, Surface, Workspace } from '../../../../shared/types';
import { useStore } from '../../../stores';
import { registerChatDropTarget, registerChatInsertTarget } from '../../Chat/chatAttachments';
import { registerMirrorDropTarget } from '../../Remote/mirrorFileSend';
import { FLOATING_DROP_ID } from '../fileDrop';
import { isSplitWorkExpanded } from '../../Pane/Pane';
import { useFileDrop } from '../useFileDrop';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const surface = (id: string, over: Partial<Surface> = {}): Surface =>
  ({ id, ptyId: `pty-${id}`, title: id, shell: 'zsh', cwd: '/', ...over }) as Surface;
const leaf = (id: string, surfaces: Surface[], activeSurfaceId = surfaces[0]?.id ?? ''): PaneLeaf =>
  ({ type: 'leaf', id, surfaces, activeSurfaceId }) as PaneLeaf;
const workspace = (id: string, panes: PaneLeaf[]): Workspace =>
  ({ id, name: id, activePaneId: panes[0].id, rootPane: { type: 'branch', id: `${id}-root`, direction: 'horizontal', children: panes } as Pane }) as Workspace;

let host: HTMLDivElement;
let root: Root;
let write: ReturnType<typeof vi.fn>;
let overBots = false;
let paths = ['/tmp/a b.txt'];
let shell = '/bin/zsh';
let undo: (() => void)[] = [];
const before = useStore.getState();
const token = vi.fn(async () => 'token');

function Probe() { overBots = useFileDrop(); return null; }

/** A pane whose work area is expanded: its terminal column is drawn again only once a terminal is its active tab. */
function ExpandedPane() {
  useFileDrop();
  const active = useStore((s) => (s.workspaces[0].rootPane as { children: PaneLeaf[] }).children[1].activeSurfaceId);
  const expanded = isSplitWorkExpanded(true, [{ id: 'm' }], [{ id: 'f' }], active);
  return createElement('div', { 'data-pane-root': 'right', 'data-pane-workspace': 'w' },
    createElement('div', { className: 'head' }),
    createElement('div', { hidden: expanded }, createElement('textarea', { className: 'xterm-helper-textarea' })));
}

/** Every workspace's panes on the screen, with the parts of a pane a drop can meet. */
function show(...workspaces: Workspace[]) {
  useStore.setState({ workspaces, activeWorkspaceId: workspaces[0].id, appRoute: 'workspaces', inspectModeActive: false, chatViewEnabled: true, floatingPanePtyId: null });
  const page = document.createElement('div');
  page.innerHTML = '<div id="sidebar"></div>' + workspaces.flatMap((w) => (w.rootPane as { children: PaneLeaf[] }).children.map((p) =>
    `<div data-pane-root="${p.id}" data-pane-workspace="${w.id}"><div class="head"></div><div data-work-tabs></div>`
    + '<div class="body"></div><div data-split-work><i></i></div></div>')).join('')
    + '<div data-floating-pane><b></b></div>';
  host.appendChild(page);
  act(() => root.render(createElement(Probe)));
}

function drag(type: string, at: string, relatedTarget: Element | null = host) {
  const dataTransfer = { types: ['Files'], files: [], dropEffect: 'none' };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { dataTransfer, relatedTarget });
  act(() => { host.querySelector(at)!.dispatchEvent(event); });
  return dataTransfer;
}
/** Dropped, and the pane's shell looked up, so what is not typed by then is not typed at all. */
async function drop(at: string) {
  drag('drop', at);
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
}
const marked = () => useStore.getState().paneDropTarget?.paneId ?? null;
const typed = () => write.mock.calls.map(([pty, text]) => [pty, text]);
const pane = (id: string, part = '.body') => `[data-pane-root="${id}"] ${part}`;

beforeEach(() => {
  paths = ['/tmp/a b.txt'];
  shell = '/bin/zsh';
  h.bots.mockClear(); h.notice.mockClear(); h.focused.length = 0;
  write = vi.fn(async () => undefined);
  const callbacks: ((paths: string[], register: () => Promise<string | null>) => void)[] = [];
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'darwin',
    pty: { write, list: async () => useStore.getState().workspaces.flatMap((w) => (w.rootPane as { children: PaneLeaf[] }).children)
      .flatMap((p) => p.surfaces.map((s) => ({ id: s.ptyId, shell, wslDistro: 'Ubuntu' }))) },
    onFileDrop: (cb: (typeof callbacks)[number]) => { callbacks.push(cb); return () => { callbacks.length = 0; }; },
  };
  // What preload does, on `document`.
  const over = (e: Event) => { e.preventDefault(); (e as DragEvent).dataTransfer!.dropEffect = 'copy'; };
  const dropped = (e: Event) => { e.preventDefault(); callbacks.forEach((cb) => cb(paths, token)); };
  document.addEventListener('dragover', over);
  document.addEventListener('drop', dropped);
  undo = [() => document.removeEventListener('dragover', over), () => document.removeEventListener('drop', dropped)];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host.appendChild(document.createElement('div')));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  undo.forEach((f) => f());
  useStore.setState(before, true);
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('a file dropped on a pane', () => {
  it('goes to the pane under the pointer, not to the focused one, and makes it the active one', async () => {
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', [surface('r')])]));
    expect(drag('dragover', pane('right')).dropEffect).toBe('copy');
    expect(marked()).toBe('right');
    await drop(pane('right'));
    expect(typed()).toEqual([['pty-r', '"/tmp/a b.txt"']]);
    expect(useStore.getState().workspaces[0].activePaneId).toBe('right');
    expect(h.focused).toEqual(['pty-r']);
    expect(marked()).toBeNull();
  });

  it('is typed as one path by the rules of that pane\'s shell, and one it cannot read is named instead', async () => {
    (window as unknown as { electronAPI: { platform: string } }).electronAPI.platform = 'win32';
    show(workspace('w', [leaf('left', [surface('git')]), leaf('right', [surface('cmd')])]));
    shell = 'C:\\Program Files\\Git\\bin\\bash.exe';
    paths = ['C:\\a\\report(1).txt', 'C:\\b.txt'];
    await drop(pane('left'));
    shell = 'C:\\Windows\\System32\\cmd.exe';
    paths = ['C:\\a\\%PATH%.txt'];
    await drop(pane('right'));
    expect(typed()).toEqual([['pty-git', "'C:\\a\\report(1).txt' 'C:\\b.txt'"]]);
    expect(useStore.getState().toasts.at(-1)?.message).toContain('%PATH%.txt');
  });

  it('is typed by its Linux path in a WSL pane of the same distribution, and named in one of another', async () => {
    (window as unknown as { electronAPI: { platform: string } }).electronAPI.platform = 'win32';
    show(workspace('w', [leaf('left', [surface('wsl')])]));
    shell = 'C:\\Windows\\System32\\wsl.exe';
    paths = ['\\\\wsl.localhost\\Ubuntu\\home\\me\\a.txt', '\\\\wsl.localhost\\Debian\\home\\me\\b.txt'];
    await drop(pane('left'));
    expect(typed()).toEqual([['pty-wsl', '/home/me/a.txt']]);
    expect(useStore.getState().toasts.at(-1)?.message).toContain('b.txt');
  });

  it('knows the shell before the drop, so a key pressed right after it comes after the path', async () => {
    show(workspace('w', [leaf('left', [surface('early')])]));
    drag('dragover', pane('left'));
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    drag('drop', pane('left'));
    await Promise.resolve();
    await Promise.resolve();
    void window.electronAPI.pty.write('pty-early', '\r');
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    expect(typed()).toEqual([['pty-early', '"/tmp/a b.txt"'], ['pty-early', '\r']]);
  });

  it('counts the header as part of the pane, and moves the mark with the pointer', () => {
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', [surface('r')])]));
    drag('dragenter', pane('right', '.head'));
    expect(marked()).toBe('right');
    drag('dragover', pane('left'));
    expect(marked()).toBe('left');
    drag('dragleave', pane('left'), null);
    expect(marked()).toBeNull();
  });

  it('takes the mark away once the pointer moves again, and leaves a pane drag\'s mark alone', () => {
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', [surface('r')])]));
    const move = () => act(() => { host.dispatchEvent(new Event('pointermove', { bubbles: true })); });
    drag('dragover', pane('right'));
    move();
    expect(marked()).toBeNull();
    act(() => useStore.getState().setPaneDropTarget({ paneId: 'left', edge: 'top' }));
    move();
    expect(marked()).toBe('left');
  });

  it('finds the pane in another workspace on the screen, which becomes the active one', async () => {
    show(workspace('w1', [leaf('a', [surface('a')])]), workspace('w2', [leaf('b', [surface('b')]), leaf('c', [surface('c')])]));
    drag('dragover', pane('c'));
    expect(marked()).toBe('c');
    await drop(pane('c'));
    expect(typed()).toEqual([['pty-c', '"/tmp/a b.txt"']]);
    expect(useStore.getState().activeWorkspaceId).toBe('w2');
    expect(useStore.getState().workspaces[1].activePaneId).toBe('c');
  });

  it('is a chip in that pane\'s own composer while it shows the chat', async () => {
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', [surface('r', { viewMode: 'chat' })])]));
    const take = vi.fn();
    const focus = vi.fn();
    undo.push(registerChatDropTarget('pty-r', take), registerChatInsertTarget('pty-r', { insert: () => true, focus }));
    await drop(pane('right'));
    expect(take).toHaveBeenCalledWith(['/tmp/a b.txt']);
    expect(focus).toHaveBeenCalled();
    expect(typed()).toEqual([]);
  });

  it('is uploaded by another PC\'s pane, which says so when it is not connected', async () => {
    const mirror = surface('m', { ptyId: '', surfaceType: 'remote-terminal' });
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', [mirror])]));
    await drop(pane('right'));
    expect(h.notice).toHaveBeenCalledWith('not-connected', expect.any(String));
    const take = vi.fn();
    undo.push(registerMirrorDropTarget('m', take));
    await drop(pane('right'));
    expect(take).toHaveBeenCalledWith(token);
    expect(typed()).toEqual([]);
  });

  it('puts typing into another PC\'s terminal that an expanded work area had hidden', async () => {
    const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get')
      .mockImplementation(function (this: HTMLElement) { return this.closest('[hidden]') ? null : document.body; });
    undo.push(() => offsetParent.mockRestore(), registerMirrorDropTarget('m', vi.fn()));
    const tabs = [surface('m', { ptyId: '', surfaceType: 'remote-terminal' }), surface('f', { ptyId: '', surfaceType: 'editor' })];
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', tabs, 'f')]));
    host.lastElementChild!.remove();
    act(() => root.render(createElement(ExpandedPane)));
    await drop(pane('right', '.head'));
    expect(document.activeElement).toBe(host.querySelector('textarea'));
  });

  it('waits for a chat composer that is not drawn yet, then is a chip there and takes the focus', async () => {
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', [surface('r', { viewMode: 'chat' })])]));
    await drop(pane('right'));
    const [take, focus] = [vi.fn(), vi.fn()];
    undo.push(registerChatDropTarget('pty-r', take), registerChatInsertTarget('pty-r', { insert: () => true, focus }));
    await Promise.resolve();
    expect(take).toHaveBeenCalledExactlyOnceWith(['/tmp/a b.txt']);
    expect(focus).toHaveBeenCalledOnce();
    expect(typed()).toEqual([]);
    const again = vi.fn();
    undo.push(registerChatDropTarget('pty-r', again));
    expect(again).not.toHaveBeenCalled();
  });

  it('gives a composer that comes later every file still waiting, and none that waited too long', async () => {
    show(workspace('w', [leaf('left', [surface('l', { viewMode: 'chat' })])]));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    undo.push(() => clock.mockRestore());
    for (const [at, path] of [[0, '/old'], [10_000, '/a'], [19_000, '/b']] as const) {
      clock.mockReturnValue(at);
      paths = [path];
      await drop(pane('left'));
    }
    const take = vi.fn();
    undo.push(registerChatDropTarget('pty-l', take));
    expect(take).toHaveBeenCalledExactlyOnceWith(['/a', '/b']);
  });

  it('leaves the focus alone when another pane is the active one by the time the composer is there', async () => {
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', [surface('r', { viewMode: 'chat' })])]));
    await drop(pane('right'));
    act(() => { useStore.getState().focusPaneSurface('w', 'left', 'l'); });
    const [take, focus] = [vi.fn(), vi.fn()];
    undo.push(registerChatDropTarget('pty-r', take), registerChatInsertTarget('pty-r', { insert: () => true, focus }));
    await Promise.resolve();
    expect(take).toHaveBeenCalledOnce();
    expect(focus).not.toHaveBeenCalled();
  });

  it.each(['editor', 'diff', 'browser', 'placeholder'] as const)('is refused by a pane showing a %s: no mark, no drop, nothing in the focused pane', async (surfaceType) => {
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', [surface('r', { ptyId: '', surfaceType: surfaceType as Surface['surfaceType'] })])]));
    drag('dragover', pane('left'));
    expect(drag('dragover', pane('right')).dropEffect).toBe('none');
    expect(marked()).toBeNull();
    await drop(pane('right'));
    expect(typed()).toEqual([]);
    expect(useStore.getState().workspaces[0].activePaneId).toBe('left');
  });

  it('beside a file, goes to the terminal; the file and its tabs refuse it', async () => {
    const file = surface('f', { ptyId: '', surfaceType: 'editor' });
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', [surface('r'), file], 'f')]));
    expect(drag('dragover', pane('right', 'i')).dropEffect).toBe('none');
    expect(drag('dragover', pane('right', '[data-work-tabs]')).dropEffect).toBe('none');
    expect(drag('dragover', pane('right')).dropEffect).toBe('copy');
    await drop(pane('right'));
    expect(typed()).toEqual([['pty-r', '"/tmp/a b.txt"']]);
  });

  it('beside every pane, goes to the focused one, which is marked', async () => {
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', [surface('r')])]));
    drag('dragover', '#sidebar');
    expect(marked()).toBe('left');
    await drop('#sidebar');
    expect(typed()).toEqual([['pty-l', '"/tmp/a b.txt"']]);
  });

  it('goes to the floating terminal while that is open', async () => {
    show(workspace('w', [leaf('left', [surface('l')])]));
    useStore.setState({ floatingPanePtyId: 'pty-float' });
    drag('dragover', '[data-floating-pane] b');
    expect(marked()).toBe(FLOATING_DROP_ID);
    await drop('[data-floating-pane] b');
    expect(typed()).toEqual([['pty-float', '"/tmp/a b.txt"']]);
    expect(h.focused).toEqual(['pty-float']);
  });

  it.each(['git', 'fleet', 'schedules', 'remote', 'plugins', 'settings'] as const)('is refused on the %s page, which covers the panes', async (appRoute) => {
    show(workspace('w', [leaf('left', [surface('l')])]));
    useStore.setState({ appRoute });
    expect(drag('dragover', '#sidebar').dropEffect).toBe('none');
    expect([overBots, marked()]).toEqual([false, null]);
    await drop('#sidebar');
    expect(typed()).toEqual([]);
  });

  it('is refused while another PC\'s workspace, or the question which one to open, covers the panes', async () => {
    show(workspace('w', [leaf('left', [surface('l')])]));
    const covers = [
      { activeRemoteKey: 'k', remoteWorkspaces: [{ key: 'k' }] as never },
      { activeRemoteKey: null, pcRail: { ...before.pcRail, activePcId: 'pc' }, pcRailHosts: [{ id: 'pc', label: 'PC' }] as never },
    ];
    for (const state of covers) {
      useStore.setState(state);
      expect(drag('dragover', '#sidebar').dropEffect).toBe('none');
      expect(marked()).toBeNull();
      await drop('#sidebar');
    }
    expect(typed()).toEqual([]);
  });

  it('over a covering page still goes to the open floating terminal, and with the page inspector to the panes', async () => {
    show(workspace('w', [leaf('left', [surface('l')]), leaf('right', [surface('r')])]));
    useStore.setState({ appRoute: 'git', floatingPanePtyId: 'pty-float' });
    await drop('[data-floating-pane] b');
    useStore.setState({ inspectModeActive: true });
    await drop(pane('right'));
    expect(typed().map(([pty]) => pty)).toEqual(['pty-float', 'pty-r']);
  });

  it('on the Bots page goes to that page, which is told while files are over it', async () => {
    show(workspace('w', [leaf('left', [surface('l')])]));
    useStore.setState({ appRoute: 'bots' });
    expect(drag('dragover', pane('left')).dropEffect).toBe('copy');
    expect([overBots, marked()]).toEqual([true, null]);
    await drop(pane('left'));
    expect(h.bots).toHaveBeenCalledWith(['/tmp/a b.txt'], token);
    expect(overBots).toBe(false);
    expect(typed()).toEqual([]);
  });
});
