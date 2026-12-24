// The pages of bots' browser tabs: made by main, one never-shown window each.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const made = vi.hoisted(() => ({ asks: true, windows: [] as Array<Record<string, unknown>>, views: [] as Array<{ options: { webPreferences: Record<string, unknown> }; webContents: FakePage }> }));
interface FakePage { id: number; handlers: Map<string, (...args: unknown[]) => void>; loadURL: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; isDestroyed: () => boolean; debugger: { sendCommand: ReturnType<typeof vi.fn> } }
vi.mock('electron', () => {
  let ids = 100;
  class BrowserWindow {
    destroyed = false;
    contentView = { addChildView: vi.fn() };
    constructor(readonly options: Record<string, unknown>) { made.windows.push(this as never); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  class WebContentsView {
    webContents: FakePage;
    setBounds = vi.fn();
    constructor(readonly options: { webPreferences: Record<string, unknown> }) {
      const handlers = new Map<string, (...args: unknown[]) => void>();
      let gone = false;
      this.webContents = {
        id: ids++, handlers, loadURL: vi.fn(async () => undefined), close: vi.fn(() => { gone = true; }), isDestroyed: () => gone,
        getURL: () => 'https://example.com/a', mainFrame: { url: 'https://example.com/a' }, on: (name: string, fn: (...args: unknown[]) => void) => { handlers.set(name, fn); }, once: vi.fn(), setWindowOpenHandler: vi.fn(), setAudioMuted: vi.fn(),
        listenerCount: (name: string) => (name === '-run-dialog' && made.asks ? 1 : 0), removeAllListeners: (name: string) => { handlers.delete(name); },
        debugger: { isAttached: () => true, on: (name: string, fn: (...args: unknown[]) => void) => { if (name !== 'message') return; const before = handlers.get('debugger'); handlers.set('debugger', (...args) => { before?.(...args); fn(...args); }); }, sendCommand: vi.fn(async () => ({})) },
      } as never;
      made.views.push(this as never);
    }
  }
  return { app: { getPath: () => '' }, BrowserWindow, WebContentsView, webContents: {}, session: { fromPartition: () => ({ on: () => undefined, setPermissionRequestHandler: () => undefined, setPermissionCheckHandler: () => undefined }) } };
});
vi.mock('../../spellcheckSetting', () => ({ spellcheckEnabled: () => false }));

import { setBotBrowserClearer } from '../botBrowserSession';
import { marksOf } from '../maskedReads';
import { readBotTabs, type BotTab } from '../../../shared/botPages';
import { BotPages, REFUSED_COMMANDS_JS } from '../BotPages';
import { guestPreferences } from '../guestPage';

const TAB: BotTab = { surfaceId: 's1', workspaceId: 'ws', partition: 'persist:wmux-bot-0000beef', url: 'https://example.com/a' };
const platform = process.platform;
const on = (p: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: p });

function rig() {
  const deps = { asleep: vi.fn(), register: vi.fn(async () => undefined), forget: vi.fn(), changed: vi.fn(), answer: vi.fn((): { accept: boolean; text?: string; flood?: boolean } => ({ accept: true, text: 'typed' })), refused: vi.fn(), gone: vi.fn(), seen: vi.fn(), ask: vi.fn((): Promise<boolean> | null => null) };
  return { deps, pages: new BotPages(deps) };
}

beforeEach(() => { made.asks = true; made.windows.length = made.views.length = 0; on('darwin'); });
afterEach(() => { on(platform); setBotBrowserClearer(null); });

describe('BotPages', () => {
  it('makes no page for a tab the window has, only once something wakes it', async () => {
    const { deps, pages } = rig();
    pages.sync([TAB]);
    expect(deps.asleep).toHaveBeenCalledExactlyOnceWith('s1', 'bot-0000beef', 'ws');
    expect(made.windows).toHaveLength(0);
    expect(pages.wake('s1')).toBe(true);
    await vi.waitFor(() => expect(made.views[0].webContents.loadURL).toHaveBeenCalledWith('https://example.com/a'), { timeout: 5_000 });
    const page = made.views[0].webContents;
    // Blank first (else no command is answered), then set up, then its address, then given out.
    expect(page.loadURL.mock.calls.map(([url]) => url)).toEqual(['about:blank', 'https://example.com/a']);
    const set = page.debugger.sendCommand.mock.invocationCallOrder;
    expect(set[0]).toBeGreaterThan(page.loadURL.mock.invocationCallOrder[0]);
    expect(set[set.length - 1]).toBeLessThan(page.loadURL.mock.invocationCallOrder[1]);
    await vi.waitFor(() => expect(deps.register).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(deps.register.mock.invocationCallOrder[0]).toBeGreaterThan(page.loadURL.mock.invocationCallOrder[1]);
    expect(pages.wake('s1')).toBe(true);
    expect(made.views).toHaveLength(1);
  });

  it('holds the page to the rules of every in-app page, in the bot\'s own profile, in a window that never shows', () => {
    const { pages } = rig();
    pages.sync([TAB]);
    pages.wake('s1');
    expect(made.views[0].options.webPreferences).toEqual({ ...guestPreferences(TAB.partition), partition: TAB.partition, disableDialogs: true });
    expect((made.windows[0] as { options: unknown }).options).toMatchObject({ show: false, focusable: false, skipTaskbar: true });
  });

  it('makes none for a deleted bot, an unknown tab, or on a system it was not measured on', () => {
    const { pages } = rig();
    pages.sync([TAB]);
    expect(pages.wake('other')).toBe(false);
    for (const p of ['linux', 'win32'] as const) { on(p); expect(pages.wake('s1'), p).toBe(false); }
    on('darwin');
    setBotBrowserClearer(async () => undefined, () => true);
    expect(pages.wake('s1')).toBe(false);
    expect(made.windows).toHaveLength(0);
  });

  it('closes the page and its window with the tab, and all of them before a quit', () => {
    const { deps, pages } = rig();
    pages.sync([TAB, { ...TAB, surfaceId: 's2' }]);
    pages.wake('s1');
    pages.wake('s2');
    pages.sync([{ ...TAB, surfaceId: 's2' }]);
    expect(deps.forget).toHaveBeenCalledExactlyOnceWith('s1');
    expect([made.views[0].webContents.close.mock.calls.length, made.windows.map((w) => w.destroyed)]).toEqual([1, [true, false]]);
    pages.closeAll();
    expect(made.windows.map((w) => w.destroyed)).toEqual([true, true]);
    // The tab is there, asleep; it wakes only if the app stays after all.
    expect(deps.asleep).toHaveBeenLastCalledWith('s2', 'bot-0000beef', 'ws');
    expect(pages.wake('s2')).toBe(false);
    pages.reopen();
    expect(pages.wake('s2')).toBe(true);
  });

  it('tells the window where the page is, and wakes there again', async () => {
    const { deps, pages } = rig();
    pages.sync([TAB]);
    pages.wake('s1');
    await vi.waitFor(() => expect(deps.register).toHaveBeenCalled(), { timeout: 5_000 });
    made.views[0].webContents.handlers.get('did-navigate')!({}, 'https://example.com/b');
    expect(deps.changed).toHaveBeenCalledWith({ surfaceId: 's1', url: 'https://example.com/b' });
    pages.sync([TAB]); // the window's list still has the old address
    pages.sleep('s1');
    pages.wake('s1');
    await vi.waitFor(() => expect(made.views[1].webContents.loadURL).toHaveBeenCalledWith('https://example.com/b'), { timeout: 5_000 });
    // A late event of the page that went says nothing.
    deps.changed.mockClear();
    made.views[0].webContents.handlers.get('did-navigate')!({}, 'https://example.com/old');
    expect(deps.changed).not.toHaveBeenCalled();
  });

  it('sleeps again when the page\'s process ends, and opens web addresses only', async () => {
    const { deps, pages } = rig();
    pages.sync([{ ...TAB, url: 'file:///etc/hosts' }]);
    pages.wake('s1');
    await vi.waitFor(() => expect(made.views[0].webContents.loadURL).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    expect(made.views[0].webContents.loadURL).toHaveBeenLastCalledWith('about:blank');
    made.views[0].webContents.handlers.get('render-process-gone')!();
    expect(made.windows[0].destroyed).toBe(true);
    expect(deps.asleep).toHaveBeenCalledTimes(2);
  });

  it('opens a new address in the page, or once it wakes, and asks for one small picture after a load', async () => {
    const { pages } = rig();
    pages.sync([TAB]);
    pages.navigate('s1', 'https://example.com/n1');
    pages.navigate('s1', 'javascript:alert(1)');
    pages.wake('s1');
    const page = made.views[0].webContents;
    await vi.waitFor(() => expect(page.loadURL).toHaveBeenCalledWith('https://example.com/n1'), { timeout: 5_000 });
    pages.navigate('s1', 'https://example.com/n2');
    expect(page.loadURL).toHaveBeenLastCalledWith('https://example.com/n2');
    expect(page.loadURL).not.toHaveBeenCalledWith('javascript:alert(1)');
    page.handlers.get('dom-ready')!();
    expect(page.debugger.sendCommand).toHaveBeenLastCalledWith('Page.captureScreenshot', expect.objectContaining({ clip: expect.objectContaining({ width: 1, height: 1 }) }));
  });

  it('answers a page\'s questions itself, and leaves Electron\'s own no when it is not asked', async () => {
    const { deps, pages } = rig();
    pages.sync([TAB, { ...TAB, surfaceId: 's2' }]);
    pages.wake('s1');
    await vi.waitFor(() => expect(deps.register).toHaveBeenCalled(), { timeout: 5_000 });
    const reply = vi.fn();
    made.views[0].webContents.handlers.get('-run-dialog')!({ dialogType: 'confirm', messageText: 'Delete?' }, reply);
    expect(deps.answer).toHaveBeenCalledWith('s1', 'confirm', 'Delete?');
    expect(reply).toHaveBeenCalledWith(true, 'typed');
    // A person who has the page open answers it instead, and the agent's side is not asked.
    deps.answer.mockClear();
    deps.ask.mockReturnValueOnce(Promise.resolve(false));
    made.views[0].webContents.handlers.get('-run-dialog')!({ dialogType: 'confirm', messageText: 'Pay?', frame: { url: 'https://pay.example/x' } }, reply);
    await Promise.resolve();
    expect(deps.ask).toHaveBeenLastCalledWith('s1', 'confirm', 'Pay?', 'https://pay.example/x');
    expect(reply).toHaveBeenLastCalledWith(false, '');
    expect(deps.answer).not.toHaveBeenCalled();
    reply.mockClear();
    // One that asks without end waits a moment for each answer.
    deps.answer.mockReturnValue({ accept: false, flood: true });
    vi.useFakeTimers();
    made.views[0].webContents.handlers.get('-run-dialog')!({ dialogType: 'alert', messageText: 'x' }, reply);
    expect(reply).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(reply).toHaveBeenLastCalledWith(false, '');
    vi.useRealTimers();
    made.asks = false;
    pages.wake('s2');
    await vi.waitFor(() => expect(deps.register).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    expect(made.views[1].webContents.handlers.has('-run-dialog')).toBe(false);
  });

  it('refuses a file chooser and a sign-in and says so, and sets every frame of another site up before it runs', async () => {
    const { deps, pages } = rig();
    pages.sync([TAB]);
    pages.wake('s1');
    await vi.waitFor(() => expect(deps.register).toHaveBeenCalled(), { timeout: 5_000 });
    const page = made.views[0].webContents;
    page.handlers.get('login')!({}, {}, { host: 'example.com' });
    const certificate = vi.fn(), preventDefault = vi.fn();
    page.handlers.get('select-client-certificate')!({ preventDefault }, 'https://example.com', [{}], certificate);
    expect([preventDefault.mock.calls.length, certificate.mock.calls]).toEqual([1, [[]]]);
    deps.refused.mockClear();
    page.handlers.get('login')!({}, {}, { host: 'example.com' });
    page.debugger.sendCommand.mockClear();
    page.handlers.get('debugger')!({}, 'Target.attachedToTarget', { sessionId: 'far', targetInfo: { targetId: 'f' } });
    await vi.waitFor(() => expect(page.debugger.sendCommand).toHaveBeenLastCalledWith('Runtime.runIfWaitingForDebugger', {}, 'far'), { timeout: 5_000 });
    expect(page.debugger.sendCommand.mock.calls.filter((c) => c[2] === 'far').map(([m]) => m)).toEqual([
      'Page.enable', 'Page.addScriptToEvaluateOnNewDocument', 'Page.addScriptToEvaluateOnNewDocument', 'Page.addScriptToEvaluateOnNewDocument', 'Page.setInterceptFileChooserDialog', 'Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger',
    ]);
    page.handlers.get('debugger')!({}, 'Page.fileChooserOpened', {});
    expect(deps.refused.mock.calls).toEqual([['s1', 'sign-in question', 'example.com'], ['s1', 'file chooser', '']]);
  });

  it('moves the page into a window a person sees and back, without a load, and lets them choose files there', async () => {
    const { deps, pages } = rig();
    pages.sync([TAB]);
    pages.wake('s1');
    const seen = { getContentSize: () => [1100, 800], contentView: { addChildView: vi.fn() } };
    // Not while it is still being made.
    expect(pages.show('s1', seen as never)).toBeNull();
    await vi.waitFor(() => expect(deps.register).toHaveBeenCalled(), { timeout: 5_000 });
    const page = made.views[0].webContents;
    const loads = page.loadURL.mock.calls.length;
    page.debugger.sendCommand.mockClear();
    expect(pages.show('s1', seen as never, 44)).toBe(page);
    pages.show('s1', seen as never, 88);
    // An address someone sends it to is not where it is, and does not take the page from the person.
    pages.navigate('s1', 'https://bank.example/');
    expect(page.loadURL).toHaveBeenCalledTimes(loads);
    expect(pages.urlOf('s1')).toBe('https://example.com/a');
    expect(deps.changed).toHaveBeenLastCalledWith({ surfaceId: 's1', url: 'https://example.com/a' });
    const view = made.views[0] as unknown as { setBounds: ReturnType<typeof vi.fn> };
    expect(seen.contentView.addChildView).toHaveBeenCalledOnce();
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 88, width: 1100, height: 712 });
    pages.hide('s1');
    // Hidden again it goes there, and still says where it is until it has arrived.
    pages.navigate('s1', 'https://example.org/');
    expect(page.loadURL).toHaveBeenLastCalledWith('https://example.org/');
    expect(pages.urlOf('s1')).toBe('https://example.com/a');
    page.loadURL.mock.calls.pop();
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1280, height: 800 });
    expect(page.debugger.sendCommand.mock.calls.map(([m, p]) => [m, p.enabled])).toEqual([['Page.setInterceptFileChooserDialog', false], ['Page.setInterceptFileChooserDialog', true]]);
    expect(page.loadURL).toHaveBeenCalledTimes(loads);
    // Not slowed down or let go while it is looked at.
    expect(deps.seen.mock.calls).toEqual([['s1', true], ['s1', false]]);
    // One that goes while a person has it open takes its window along.
    pages.show('s1', seen as never);
    pages.sync([]);
    expect(deps.gone).toHaveBeenCalledExactlyOnceWith('s1');
  });

  it('takes printing and copying away from a page, however it spells them, and no other command', () => {
    const native = vi.fn((_command: string) => true);
    class Document { execCommand(command: unknown): boolean { return native(String(command)); } }
    class HTMLVideoElement { requestPictureInPicture(): unknown { return native('pip'); } }
    const window: Record<string, unknown> = { print: native, documentPictureInPicture: {}, HTMLVideoElement };
    new Function('window', 'Document', 'DOMException', REFUSED_COMMANDS_JS)(window, Document, Error);
    expect(window['documentPictureInPicture']).toBeUndefined();
    (new HTMLVideoElement().requestPictureInPicture() as Promise<unknown>).catch(() => undefined);
    const page = new Document();
    let reads = 0;
    const changing = { toString: () => (reads++ ? 'copy' : 'bold') };
    (window['print'] as () => void)();
    expect(['print', 'copy', 'CUT', 'Copy'].map((c) => page.execCommand(c))).toEqual([false, false, false, false]);
    expect(native).not.toHaveBeenCalled();
    expect([page.execCommand('selectAll'), page.execCommand('constructor'), page.execCommand(changing)]).toEqual([true, true, true]);
    expect(native.mock.calls).toEqual([['selectAll'], ['constructor'], ['bold']]);
    expect(() => { 'use strict'; Object.defineProperty(Document.prototype, 'execCommand', { value: native }); }).toThrow();
  });

  it('sleeps when the page closes itself, and wakes with a new one', async () => {
    const { deps, pages } = rig();
    pages.sync([TAB]);
    pages.wake('s1');
    await vi.waitFor(() => expect(deps.register).toHaveBeenCalled(), { timeout: 5_000 });
    const page = made.views[0].webContents;
    page.isDestroyed = () => true;
    page.handlers.get('destroyed')!();
    expect(page.close).not.toHaveBeenCalled();
    expect(made.windows[0].destroyed).toBe(true);
    expect(deps.asleep).toHaveBeenCalledTimes(2);
    expect(pages.wake('s1')).toBe(true);
    expect(made.views).toHaveLength(2);
    // Its own end after that says nothing about the new one.
    page.handlers.get('destroyed')!();
    expect(made.windows[1].destroyed).toBe(false);
  });

  it('lets a page go with its task, but not one a person has open', async () => {
    const { deps, pages } = rig();
    pages.sync([TAB, { ...TAB, surfaceId: 's2', workspaceId: 'ws2' }]);
    for (const id of ['s1', 's2']) pages.wake(id);
    await vi.waitFor(() => expect(deps.register).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    pages.show('s2', { getContentSize: () => [800, 600], contentView: { addChildView: vi.fn() } } as never);
    pages.keepOnly([]);
    expect(made.windows.map((w) => w.destroyed)).toEqual([true, false]);
    expect(pages.has('s1')).toBe(true);
    pages.hide('s2');
    pages.keepOnly(['ws2']);
    expect(made.windows[1].destroyed).toBe(false);
    pages.keepOnly([]);
    expect(made.windows[1].destroyed).toBe(true);
  });

  it('remembers what a person had open in a tab when its page sleeps and wakes', async () => {
    const { deps, pages } = rig();
    pages.sync([TAB]);
    pages.wake('s1');
    await vi.waitFor(() => expect(deps.register).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    pages.show('s1', { getContentSize: () => [800, 600], contentView: { addChildView: vi.fn() } } as never);
    const first = marksOf(made.views[0].webContents as never);
    expect(first?.shown).toBe(true);
    pages.sleep('s1');
    expect(first?.shown).toBe(false);
    pages.wake('s1');
    expect(marksOf(made.views[1].webContents as never)).toBe(first);
  });

  it('takes only bots\' tabs from the window', () => {
    expect(readBotTabs([TAB, { ...TAB, partition: 'persist:wmux-default' }, { ...TAB, url: 1 }, null, 'x'])).toEqual([TAB]);
    expect(readBotTabs('x')).toEqual([]);
  });
});
