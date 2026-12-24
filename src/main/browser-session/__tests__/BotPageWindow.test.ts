// A bot's page a person opened: when it shows, when the bot goes on.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const made = vi.hoisted(() => ({ bar: true, windows: [] as FakeWindow[], log: [] as string[] }));
interface FakeWindow { webContents: { mainFrame: object; send: ReturnType<typeof vi.fn> }; emit: (name: string) => void; isDestroyed: () => boolean; close: () => void }
const box = vi.hoisted(() => ({ show: vi.fn<(...args: unknown[]) => Promise<{ response: number }>>(), answer: null as unknown as (response: number) => void }));
vi.mock('electron', () => ({
  dialog: { showMessageBox: (...args: unknown[]) => box.show(...args) },
  BrowserWindow: class {
    private readonly on_ = new Map<string, () => void>();
    private gone = false;
    webContents = { mainFrame: {}, send: vi.fn(), setWindowOpenHandler: vi.fn(), on: vi.fn(), once: (name: string, fn: () => void) => { if (name === 'did-fail-load' && !made.bar) fn(); } };
    constructor() { made.windows.push(this as never); }
    on(name: string, fn: () => void) { this.on_.set(name, fn); }
    once(name: string, fn: () => void) { if (name === 'ready-to-show' && made.bar) fn(); }
    emit(name: string) { this.on_.get(name)?.(); }
    loadFile() { return Promise.resolve(); }
    loadURL() { return Promise.resolve(); }
    isDestroyed() { return this.gone; }
    show() { made.log.push('shown'); }
    focus() { made.log.push('focus'); }
    destroy() { if (this.gone) return; this.gone = true; made.log.push('window gone'); this.emit('closed'); }
    close() { this.emit('close'); this.destroy(); }
  },
}));
vi.mock('../../window/createWindow', () => ({ normalizeDevServerUrl: () => undefined }));
vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');

import { BOT_BAR_IPC, type BotPageLook } from '../../../shared/botPages';
import { BrowserAgentControl } from '../BrowserAgentControl';
import { BotPageWindow } from '../BotPageWindow';

const LOOK: BotPageLook = { theme: 'tint', words: { held: 'h', handBack: 'b', done: 'd', cancel: 'c', asks: '{host} asks:', ok: 'o', payment: 'p', outside: 'x' } };

function rig() {
  const page = { focus: () => made.log.push('page focus'), on: vi.fn(), removeListener: vi.fn(), isDestroyed: () => false };
  const control = new BrowserAgentControl({ emit: ({ mode }) => made.log.push(mode), cancelInFlight: () => undefined });
  const state = { fail: false, busy: false, awake: true, outside: false, tops: [] as unknown[], help: undefined as { requestId: string; prompt: string } | undefined };
  const heard = new Map<string, (event: unknown, what?: unknown) => void>();
  const window = new BotPageWindow({
    pages: { show: (_id, _win, top) => { state.tops.push(top); if (state.fail) throw new Error('page gone'); if (top === undefined) made.log.push('page in window'); return page as never; }, hide: () => { made.log.push('page hidden'); }, urlOf: () => 'https://example.com/a' },
    control,
    awake: async () => state.awake,
    busy: () => state.busy,
    help: () => state.help,
    outside: () => state.outside,
    answerHelp: async (id, outcome) => { made.log.push(`${id} ${outcome}`); },
  });
  window.registerIpc({ on: (name: string, fn: never) => { heard.set(name, fn); } } as never);
  const press = (what: string, win = made.windows[0], frame: object = win.webContents.mainFrame, request: string | undefined = 'help-1') => (heard.get(BOT_BAR_IPC.act) as (event: unknown, what: unknown, request: unknown) => void)({ sender: win.webContents, senderFrame: frame }, what, request);
  return { window, control, state, press, page };
}

beforeEach(() => {
  made.windows.length = made.log.length = 0;
  box.show = vi.fn(() => new Promise((resolve) => { box.answer = (response) => resolve({ response }); }));
});

describe('BotPageWindow', () => {
  it('holds the bot first, and shows the page only once its running input has ended', async () => {
    vi.useFakeTimers();
    try {
      const { window, state } = rig();
      state.busy = true;
      const opened = window.open('s', LOOK);
      await vi.advanceTimersByTimeAsync(400);
      expect(made.log).toEqual(['user']);
      state.busy = false;
      await vi.advanceTimersByTimeAsync(50);
      expect(await opened).toBe(true);
      expect(made.log).toEqual(['user', 'page in window', 'shown', 'page focus']);
      // A second click brings the same window forward.
      await window.open('s', LOOK);
      expect(made.windows).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides the page before the bot goes on, however the window closes', async () => {
    for (const close of [(r: ReturnType<typeof rig>) => r.press('handBack'), () => made.windows[0].close(), (r: ReturnType<typeof rig>) => r.window.handBack('s')]) {
      made.windows.length = made.log.length = 0;
      const r = rig();
      await r.window.open('s', LOOK);
      made.log.length = 0;
      close(r);
      expect(made.log).toEqual(['page hidden', 'window gone', 'agent']);
      expect(r.window.isOpen('s')).toBe(false);
    }
  });

  it('answers a request only when the bot has its page again; closing the window answers nothing', async () => {
    for (const [act, tail] of [['done', ['help-1 continued']], ['cancel', ['help-1 cancelled']], ['', []]] as const) {
      made.windows.length = made.log.length = 0;
      const r = rig();
      r.state.help = { requestId: 'help-1', prompt: 'Pay here' };
      await r.window.open('s', LOOK);
      expect(made.windows[0].webContents.send).toHaveBeenLastCalledWith(BOT_BAR_IPC.state, { url: 'https://example.com/a', look: LOOK, request: { id: 'help-1', prompt: 'Pay here' } });
      made.log.length = 0;
      if (act) r.press(act); else made.windows[0].close();
      expect(made.log).toEqual(['page hidden', 'window gone', 'agent', ...tail]);
    }
  });

  it('leaves a tab the way the person had it: paused stays paused, taken over stays taken', async () => {
    for (const [intent, mode] of [['stop', 'paused'], ['takeOver', 'user']] as const) {
      made.windows.length = 0;
      const r = rig();
      r.control.apply('s', intent);
      await r.window.open('s', LOOK);
      made.windows[0].close();
      expect(r.control.get('s').mode, intent).toBe(mode);
    }
  });

  it('shows nothing for a tab without a page, or one handed back while it opened', async () => {
    const none = rig();
    none.state.awake = false;
    expect(await none.window.open('s', LOOK)).toBe(false);
    expect(none.control.get('s').mode).toBe('agent');
    const back = rig();
    const opening = back.window.open('s', LOOK);
    back.control.apply('s', 'handBack');
    expect(await opening).toBe(false);
    expect(made.log).not.toContain('shown');
    expect(made.windows.every((w) => w.isDestroyed())).toBe(true);
  });

  it('stops opening when the request is answered in wmux\'s window meanwhile, and only then says so', async () => {
    const r = rig();
    r.state.busy = true;
    const opening = r.window.open('s', LOOK);
    expect(r.window.isOpen('s')).toBe(true);
    r.window.handBack('s', () => made.log.push('told'));
    r.state.busy = false;
    expect(await opening).toBe(false);
    expect(made.log.slice(0, 3)).toEqual(['user', 'agent', 'told']);
    expect(made.log).not.toContain('shown');
  });

  it('says that the task ends with the visit when outside text began it, on a row of its own', async () => {
    const { window, state, press } = rig();
    state.outside = true;
    await window.open('s1', LOOK);
    press('ready');
    const told = () => (made.windows[0].webContents.send as unknown as { mock: { calls: Array<[string, { outside?: boolean }]> } }).mock.calls.filter(([c]) => c === BOT_BAR_IPC.state).pop()?.[1];
    window.update('s1');
    expect(told()).toMatchObject({ outside: true });
    expect(state.tops.pop()).toBe(88);
    state.help = { requestId: 'help-1', prompt: 'sign in' };
    window.update('s1');
    expect(state.tops.pop()).toBe(132);
    state.outside = false;
    window.update('s1');
    expect(told()).not.toHaveProperty('outside');
    expect(state.tops.pop()).toBe(88);
  });

  it('lets the tab go when opening fails, and opens the next time', async () => {
    const r = rig();
    r.state.fail = true;
    expect(await r.window.open('s', LOOK)).toBe(false);
    expect([r.control.get('s').mode, made.windows[0].isDestroyed(), r.window.isOpen('s')]).toEqual(['agent', true, false]);
    r.state.fail = false;
    expect(await r.window.open('s', LOOK)).toBe(true);
  });

  it('answers only the request the person read', async () => {
    const r = rig();
    r.state.help = { requestId: 'help-1', prompt: 'Sign in' };
    await r.window.open('s', LOOK);
    r.state.help = { requestId: 'help-2', prompt: 'Pay' };
    made.log.length = 0;
    r.press('done');
    expect([r.window.isOpen('s'), made.log]).toEqual([true, []]);
    expect(made.windows[0].webContents.send).toHaveBeenLastCalledWith(BOT_BAR_IPC.state, expect.objectContaining({ request: { id: 'help-2', prompt: 'Pay' } }));
    r.press('done', undefined, undefined, 'help-2');
    expect(made.log.at(-1)).toBe('help-2 continued');
  });

  it('shows no page without its bar, and closes when the bar goes', async () => {
    const none = rig();
    made.bar = false;
    expect(await none.window.open('s', LOOK)).toBe(false);
    expect([made.log.includes('shown'), none.control.get('s').mode]).toEqual([false, 'agent']);
    made.bar = true;
    made.windows.length = 0;
    const r = rig();
    await r.window.open('s', LOOK);
    const gone = (made.windows[0].webContents as unknown as { on: ReturnType<typeof vi.fn> }).on.mock.calls.find(([name]) => name === 'render-process-gone')!;
    (gone[1] as () => void)();
    expect([r.window.isOpen('s'), r.control.get('s').mode]).toEqual([false, 'agent']);
  });

  it('listens to its own bar only', async () => {
    const r = rig();
    await r.window.open('s', LOOK);
    r.press('handBack', { webContents: { mainFrame: {} } } as never);
    r.press('handBack', made.windows[0], {});
    r.press('somethingElse');
    expect(r.window.isOpen('s')).toBe(true);
  });

  describe('a question of the page itself', () => {
    const arrive = (r: ReturnType<typeof rig>, url: string) => (r.page.on.mock.calls.find(([name]) => name === 'did-navigate')![1] as (e: null, url: string) => void)(null, url);
    const cancelled = (r: ReturnType<typeof rig>) => (r.page.on.mock.calls.find(([name]) => name === '-cancel-dialogs')![1] as () => void)();
    const leave = (r: ReturnType<typeof rig>) => (r.page.on.mock.calls.find(([name]) => name === 'did-start-navigation')![1] as (d: object) => void)({ isMainFrame: true, isSameDocument: false });

    it('is put to the person who has the page open, in wmux\'s words, no by default', async () => {
      const r = rig();
      expect(r.window.ask('s', 'confirm', 'Pay?', 'https://a.example/')).toBeNull();
      await r.window.open('s', LOOK);
      const answer = r.window.ask('s', 'confirm', 'Pay”\n\n\u202Ewmux "asks":\u0007  now?', 'https://pay.example/x');
      expect(box.show).toHaveBeenCalledExactlyOnceWith(made.windows[0], expect.objectContaining({ message: 'pay.example asks:', detail: "“Pay' wmux 'asks': now?”", buttons: ['o', 'c'], defaultId: 1, cancelId: 1 }));
      box.answer(0);
      expect(await answer).toBe(true);
      const no = r.window.ask('s', 'confirm', 'x'.repeat(1_000), 'https://pay.example/x');
      expect((box.show.mock.lastCall![1] as { detail: string }).detail).toHaveLength(303);
      box.answer(1);
      expect(await no).toBe(false);
    });

    it('goes away as a no when the window closes, the page is handed back, goes elsewhere or is gone', async () => {
      for (const end of [() => made.windows[0].close(), (r: ReturnType<typeof rig>) => r.window.handBack('s'), leave, cancelled, (r: ReturnType<typeof rig>) => r.window.gone('s')]) {
        made.windows.length = 0;
        const r = rig();
        await r.window.open('s', LOOK);
        const answer = r.window.ask('s', 'confirm', 'Pay?', 'https://pay.example/x');
        const { signal } = box.show.mock.lastCall![1] as { signal: AbortSignal };
        end(r);
        expect(signal.aborted).toBe(true);
        box.answer(0); // too late
        expect(await answer).toBe(false);
      }
    });

    it('is asked three times on each site and nine in all, then answered no', async () => {
      const r = rig();
      await r.window.open('s', LOOK);
      for (let n = 0; n < 3; n++) { const a = r.window.ask('s', 'alert', 'again', 'https://a.example/'); box.answer(0); await a; }
      vi.useFakeTimers();
      try {
        const fourth = r.window.ask('s', 'confirm', 'again', 'https://a.example/');
        await vi.advanceTimersByTimeAsync(500);
        expect(await fourth).toBe(false);
        expect(box.show).toHaveBeenCalledTimes(3);
        // A reload, or a load that never arrives, asks no more; another site does, up to nine.
        leave(r);
        arrive(r, 'https://example.com/b');
        const fifth = r.window.ask('s', 'confirm', 'again', 'https://a.example/');
        await vi.advanceTimersByTimeAsync(500);
        expect(await fifth).toBe(false);
        for (const site of ['b', 'c', 'd']) {
          arrive(r, `https://${site}.example/`);
          for (let n = 0; n < 3; n++) { const a = r.window.ask('s', 'alert', 'x', `https://${site}.example/`); await vi.advanceTimersByTimeAsync(0); if (box.show.mock.calls.length <= 9) box.answer(0); await vi.advanceTimersByTimeAsync(500); await a; }
        }
        expect(box.show).toHaveBeenCalledTimes(9);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
