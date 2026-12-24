// The pages of bots' browser tabs. Each lives in a window of its own that is
// never shown, not in a <webview>: a press in a <webview> takes the focus of
// the window the person types in, a press in here does not (measured, macOS).
//
// The window tells main which bot tabs exist (`sync`): that one list covers a
// restart, a closed tab and a cleared profile. A tab in it is asleep until a
// call of its bot's worker wakes it, and only then gets a page. From there on
// it is a tab like any other: WebviewCdpManager knows it by its surface id.
import { BrowserWindow, WebContentsView, type WebContents } from 'electron';
import { botOfBrowserPartition } from '../../shared/botBrowser';
import type { BotPageState, BotTab } from '../../shared/botPages';
import { markAuxiliaryWindow } from '../window/auxiliaryWindows';
import { FRAME_WORLD_NAME } from './frameAccess';
import { applyGuestRules, guestPreferences, setOwnSize } from './guestPage';
import { keepMarks, MASKED_WORLD, marksOf, personLeaves, personOpens, type PersonMarks } from './maskedReads';
import { frameSessionsOf } from './pageTyping';

export interface BotPagesDeps {
  /** WebviewCdpManager: a tab without a page, a page that exists, a closed tab. */
  asleep: (surfaceId: string, botId: string, workspaceId: string) => void;
  register: (surfaceId: string, webContentsId: number, workspaceId: string) => Promise<void>;
  forget: (surfaceId: string) => void;
  changed: (state: BotPageState) => void;
  /** A person looks at the page now, or no longer: one they use is not
   *  slowed down or let go to save memory. */
  seen: (surfaceId: string, visible: boolean) => void;
  /** A page that a person had open is gone. */
  gone: (surfaceId: string) => void;
  /** The answer to a page's alert, confirm or prompt. */
  answer: (surfaceId: string, type: string, message: string) => { accept: boolean; text?: string; flood?: boolean };
  /** The same, put to the person who has the page open; null when nobody has. */
  ask: (surfaceId: string, type: string, message: string, url: string) => Promise<boolean> | null;
  /** Something a page asked for that it does not get, for the agent to know. */
  refused: (surfaceId: string, type: string, message: string) => void;
}

/** The size a page is laid out in; nobody sees the window it is for. */
const PAGE = { width: 1280, height: 800 };

/** How long a tab's first address may take before the tab is given out anyway. */
const FIRST_LOAD_MS = 2_000;
/** How long a page waits for an answer once it asks without end. */
const FLOOD_MS = 500;
/** Electron's own event for a page's alert, confirm and prompt. */
const ASKS = '-run-dialog';
/** Printing opens a dialog on the person's screen whatever window the page is
 *  in, and copying puts the page's text on their clipboard; nothing in main can
 *  refuse these two commands. Before any script of the page's. */
export const REFUSED_COMMANDS_JS = `(() => {
  const { apply } = Reflect, lower = String.prototype.toLowerCase, text = String, real = Document.prototype.execCommand;
  const refused = { __proto__: null, print: 1, copy: 1, cut: 1 };
  const set = (on, name, value) => Object.defineProperty(on, name, { value, writable: false, configurable: false });
  set(window, 'print', () => undefined);
  // A small window over everything else, which no hidden page may have.
  set(window, 'documentPictureInPicture', undefined);
  const video = window.HTMLVideoElement?.prototype;
  if (video) set(video, 'requestPictureInPicture', () => Promise.reject(new DOMException('Not allowed', 'NotAllowedError')));
  set(Document.prototype, 'execCommand', function (name, ...rest) {
    const command = text(name);
    return refused[apply(lower, command, [])] ? false : apply(real, this, [command, ...rest]);
  });
})()`;

/** Only macOS is measured: elsewhere a page may not draw in a window that was
 *  never shown, or may take the focus. */
export const botPagesSupported = (platform: NodeJS.Platform = process.platform): boolean => platform === 'darwin';

const webAddress = (url: string): string => (/^https?:\/\//i.test(url) ? url : 'about:blank');

export class BotPages {
  private readonly tabs = new Map<string, BotTab>();
  /** The app is quitting: no page is made any more. */
  private closed = false;
  private readonly pages = new Map<string, { host: BrowserWindow; view: WebContentsView; page: WebContents; ready: boolean; shownIn?: BrowserWindow }>();

  /** What a person had open in a tab whose page is not there now. */
  private readonly had = new Map<string, PersonMarks>();

  constructor(private readonly deps: BotPagesDeps) {}

  /** Whether a tab is one of these: its page is main's to make. */
  has(surfaceId: string): boolean {
    return this.tabs.has(surfaceId);
  }

  /** The bot tabs the window has now, all of them. */
  sync(tabs: readonly BotTab[]): void {
    const now = new Map(tabs.map((t) => [t.surfaceId, t]));
    for (const [surfaceId, old] of [...this.tabs]) {
      if (now.get(surfaceId)?.partition === old.partition) continue;
      this.tabs.delete(surfaceId);
      this.sleep(surfaceId);
      this.deps.forget(surfaceId);
    }
    for (const tab of now.values()) {
      const known = this.tabs.has(tab.surfaceId);
      // A live page knows its own address better than the window does.
      if (!this.pages.has(tab.surfaceId)) this.tabs.set(tab.surfaceId, { ...tab });
      if (!known) this.deps.asleep(tab.surfaceId, botOfBrowserPartition(tab.partition) as string, tab.workspaceId);
    }
  }

  /** Makes the tab's page, at the address it was last at. False: it has none
   *  and gets none (unknown tab, deleted bot, a system this is not for). */
  wake(surfaceId: string): boolean {
    const tab = this.tabs.get(surfaceId);
    if (!tab || this.closed || !botPagesSupported()) return false;
    if (this.pages.has(surfaceId)) return true;
    const rules = guestPreferences(tab.partition);
    if (!rules) return false;
    const host = new BrowserWindow({ ...PAGE, show: false, focusable: false, skipTaskbar: true, webPreferences: { sandbox: true, contextIsolation: true } });
    markAuxiliaryWindow(host);
    // A page's own alert() would bring this window up on the person's screen.
    const view = new WebContentsView({ webPreferences: { ...rules, partition: tab.partition, disableDialogs: true } });
    this.pages.set(surfaceId, { host, view, page: view.webContents, ready: false });
    const had = this.had.get(surfaceId);
    if (had) keepMarks(view.webContents, had);
    host.contentView.addChildView(view);
    this.lay(view, PAGE, 0);
    applyGuestRules(view.webContents);
    view.webContents.setAudioMuted(true);
    void this.start(tab, view.webContents).catch((err) => {
      console.warn(`[bot-pages] ${surfaceId}: ${err instanceof Error ? err.message : String(err)}`);
      if (this.pages.get(surfaceId)?.view === view) this.lost(surfaceId);
    });
    return true;
  }

  private async start(tab: BotTab, page: WebContents): Promise<void> {
    // A page that never loaded anything answers no debugger command.
    await page.loadURL('about:blank');
    if (page.isDestroyed()) return;
    await this.prepare(tab.surfaceId, page);
    const entry = this.pages.get(tab.surfaceId);
    if (entry?.page !== page) return;
    this.follow(tab.surfaceId, page);
    entry.ready = true;
    // Told of only once it is on its way: a call that opens another address
    // must come after this load, not be undone by it.
    const settled = page.loadURL(webAddress(tab.url)).catch(() => undefined);
    await Promise.race([
      settled,
      new Promise<void>((resolve) => { page.once('did-navigate', () => resolve()); }),
      new Promise<void>((resolve) => { setTimeout(resolve, FIRST_LOAD_MS).unref?.(); }),
    ]);
    if (!page.isDestroyed()) await this.deps.register(tab.surfaceId, page.id, tab.workspaceId);
  }

  /** What a page nobody sees may not do on the person's screen. */
  private async prepare(surfaceId: string, page: WebContents): Promise<void> {
    // Electron asks this event for the answer to alert, confirm and prompt, in
    // every frame. Without it (`disableDialogs`) the answer is always no.
    const events = page as unknown as NodeJS.EventEmitter;
    if (events.listenerCount(ASKS) > 0) {
      events.removeAllListeners(ASKS);
      events.on(ASKS, (info: { dialogType: string; messageText: string; frame?: { url?: string } | null }, reply: (accept: boolean, text: string) => void) => {
        const person = this.deps.ask(surfaceId, info.dialogType, info.messageText, info.frame?.url || page.getURL());
        if (person) {
          void person.then((yes) => { if (!page.isDestroyed()) reply(yes, ''); });
          return;
        }
        const { accept, text, flood } = this.deps.answer(surfaceId, info.dialogType, info.messageText);
        // A page that asks without end waits for each answer, and main does not.
        if (flood) setTimeout(() => { if (!page.isDestroyed()) reply(accept, text ?? ''); }, FLOOD_MS);
        else reply(accept, text ?? '');
      });
    } else {
      console.warn(`[bot-pages] ${surfaceId}: Electron does not ask for a page's dialogs; they are all answered no`);
    }
    // With no answer Electron gives up the sign-in, and shows nothing.
    page.on('login', (_e, _details, auth) => this.deps.refused(surfaceId, 'sign-in question', auth.host));
    // A certificate names the person: the page gets none, and Electron must not pick one.
    page.on('select-client-certificate', (event, _url, _list, reply: (certificate: Electron.Certificate) => void) => {
      event.preventDefault();
      // None at all: Electron takes that too, its type does not say so.
      (reply as () => void)();
      this.deps.refused(surfaceId, 'certificate question', '');
    });
    const dbg = page.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    dbg.on('message', (_e, method) => { if (method === 'Page.fileChooserOpened') this.deps.refused(surfaceId, 'file chooser', ''); });
    const each = (sessionId?: string) => {
      const send = (method: string, params?: object) => (sessionId ? dbg.sendCommand(method, params, sessionId) : dbg.sendCommand(method, params));
      return Promise.all([
        send('Page.enable'),
        send('Page.addScriptToEvaluateOnNewDocument', { source: REFUSED_COMMANDS_JS, runImmediately: true }),
        // The world an agent's script in a frame runs in has commands of its own.
        send('Page.addScriptToEvaluateOnNewDocument', { source: REFUSED_COMMANDS_JS, worldName: FRAME_WORLD_NAME, runImmediately: true }),
        send('Page.addScriptToEvaluateOnNewDocument', { source: REFUSED_COMMANDS_JS, worldName: MASKED_WORLD, runImmediately: true }),
        send('Page.setInterceptFileChooserDialog', { enabled: !this.pages.get(surfaceId)?.shownIn }),
      ]);
    };
    await each();
    await frameSessionsOf(page).prepareEach(each);
  }

  /** Opens an address in the tab: at once in its page, else when it wakes. */
  navigate(surfaceId: string, url: string): void {
    const tab = this.tabs.get(surfaceId);
    if (!tab || webAddress(url) !== url) return;
    const page = this.pages.get(surfaceId);
    // A page a person has open stays: they type in it. The window is told where it is.
    if (page?.shownIn) { this.deps.changed({ surfaceId, url: this.urlOf(surfaceId) }); return; }
    tab.url = url;
    // One still being made opens the tab's address when it is ready.
    if (page?.ready && !page.page.isDestroyed()) void page.page.loadURL(url).catch(() => undefined); // did-fail-load is the page's own to show
  }

  /** Where the tab's page is: the document it shows, never one it was sent to. */
  urlOf(surfaceId: string): string {
    const page = this.pages.get(surfaceId)?.page;
    if (page && !page.isDestroyed()) return page.mainFrame.url;
    return this.tabs.get(surfaceId)?.url ?? '';
  }

  /** Puts the page into a window a person sees, `top` below its upper edge. */
  show(surfaceId: string, win: BrowserWindow, top = 0): WebContents | null {
    const entry = this.pages.get(surfaceId);
    if (!entry?.ready || entry.page.isDestroyed()) return null;
    const [width, height] = win.getContentSize();
    if (entry.shownIn !== win) {
      entry.shownIn = win;
      personOpens(entry.page);
      win.contentView.addChildView(entry.view);
      // A person may choose a file: they see the page that asks.
      this.interceptFiles(entry.page, false);
      entry.page.setAudioMuted(false);
      this.deps.seen(surfaceId, true);
    }
    this.lay(entry.view, { width, height: Math.max(1, height - top) }, top);
    return entry.page;
  }

  /** Puts it back where nobody sees it. */
  hide(surfaceId: string): void {
    const entry = this.pages.get(surfaceId);
    if (!entry?.shownIn) return;
    entry.shownIn = undefined;
    this.deps.seen(surfaceId, false);
    if (entry.page.isDestroyed()) return;
    personLeaves(entry.page);
    entry.host.contentView.addChildView(entry.view);
    this.lay(entry.view, PAGE, 0);
    this.interceptFiles(entry.page, true);
    entry.page.setAudioMuted(true);
  }

  private lay(view: WebContentsView, size: { width: number; height: number }, top: number): void {
    view.setBounds({ x: 0, y: top, ...size });
    setOwnSize(view.webContents, size);
  }

  private interceptFiles(page: WebContents, enabled: boolean): void {
    const params = { enabled };
    for (const session of [undefined, ...frameSessionsOf(page).all()]) {
      void page.debugger.sendCommand('Page.setInterceptFileChooserDialog', params, session).catch(() => undefined);
    }
  }

  /** Lets a page go; the tab stays, asleep. */
  sleep(surfaceId: string): void {
    const page = this.pages.get(surfaceId);
    if (!page) return;
    this.pages.delete(surfaceId);
    const had = marksOf(page.page);
    if (had) this.had.set(surfaceId, Object.assign(had, { shown: false }));
    if (page.shownIn) { this.deps.seen(surfaceId, false); this.deps.gone(surfaceId); }
    // A view's page outlives its window: it is closed by itself.
    if (!page.page.isDestroyed()) page.page.close({ waitForBeforeUnload: false });
    if (!page.host.isDestroyed()) page.host.destroy();
  }

  /** Lets the pages of tasks that ended go; their tabs stay, asleep. One a
   *  person has open stays until they close it. */
  keepOnly(workspaceIds: readonly string[]): void {
    for (const [surfaceId, page] of [...this.pages]) {
      if (!page.shownIn && !workspaceIds.includes(this.tabs.get(surfaceId)?.workspaceId ?? '')) this.lost(surfaceId);
    }
  }

  /** Every page, before the app quits or installs an update: a window that is
   *  left would hold it up. */
  closeAll(): void {
    this.closed = true;
    for (const surfaceId of [...this.pages.keys()]) this.lost(surfaceId);
  }

  /** The install did not happen: tabs may wake again. */
  reopen(): void {
    this.closed = false;
  }

  private follow(surfaceId: string, page: WebContents): void {
    const tell = (url: string) => {
      const tab = this.tabs.get(surfaceId);
      if (!tab || this.pages.get(surfaceId)?.page !== page) return;
      tab.url = url;
      this.deps.changed({ surfaceId, url });
    };
    page.on('did-navigate', (_e, url) => tell(url));
    page.on('did-navigate-in-page', (_e, url, isMainFrame) => { if (isMainFrame) tell(url); });
    // A page that was never drawn drops every press and key. Asking for one
    // small picture after each load is what ends that (measured).
    page.on('dom-ready', () => {
      if (!page.debugger.isAttached()) return;
      void page.debugger.sendCommand('Page.captureScreenshot', { clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }).catch(() => undefined);
    });
    // A page may close itself, and it is let go with its process; the next call
    // wakes a new one.
    page.on('destroyed', () => { if (this.pages.get(surfaceId)?.page === page) this.lost(surfaceId); });
    page.on('render-process-gone', () => { if (this.pages.get(surfaceId)?.page === page) this.lost(surfaceId); });
  }

  /** The page is gone; its tab sleeps, for the next call to wake. */
  private lost(surfaceId: string): void {
    const tab = this.tabs.get(surfaceId);
    this.sleep(surfaceId);
    if (tab) this.deps.asleep(surfaceId, botOfBrowserPartition(tab.partition) as string, tab.workspaceId);
  }
}
