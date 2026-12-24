// A bot's page, shown: a person opened it to look or to do a step themselves.
//
// The page moves out of its never-shown window (BotPages.ts) into this one,
// below a bar of wmux's own, and back when the window closes; it is not loaded
// again. While the window is open the tab is the person's and the bot is held:
//   open:  hold, wait for the bot's running input to end, then show
//   close: hide, then let the bot go on
import * as path from 'node:path';
import { BrowserWindow, dialog, type IpcMain, type IpcMainEvent, type WebContents } from 'electron';
import type { BrowserAgentControlMode } from '../../shared/browserAgentControl';
import type { BrowserHelpOutcome } from '../../shared/browserHelp';
import { BOT_BAR_HEIGHT, BOT_BAR_IPC, plainPageText, type BotBarState, type BotPageLook } from '../../shared/botPages';
import { markAuxiliaryWindow } from '../window/auxiliaryWindows';
import { normalizeDevServerUrl } from '../window/createWindow';
import type { BotPages } from './BotPages';
import type { BrowserAgentControl } from './BrowserAgentControl';

/** How long the bot's running input may take to end. Nothing new starts under
 *  the hold, so the page is shown after it in any case. */
const INPUT_END_MS = 5_000;
/** Questions of one page put to the person; what it asks after that is answered no. */
const MAX_QUESTIONS = 3;
/** And of all pages while the window is open. */
const MAX_QUESTIONS_IN_ALL = 9;
/** How long a page waits for each no after that. */
const UNASKED_MS = 500;
/** Without its bar, which says whose page it is, the page is not shown. */
const BAR_PAINT_MS = 5_000;

export interface BotPageWindowDeps {
  pages: Pick<BotPages, 'show' | 'hide' | 'urlOf'>;
  control: Pick<BrowserAgentControl, 'get' | 'apply'>;
  /** Makes sure the tab has its page. False: it has none. */
  awake: (surfaceId: string) => Promise<boolean>;
  /** Whether an action of the bot's still runs on the tab. */
  busy: (surfaceId: string) => boolean;
  /** The request open on the tab, if any, and its answer. */
  help: (surfaceId: string) => { requestId: string; prompt: string; kind?: 'payment' } | undefined;
  answerHelp: (requestId: string, outcome: BrowserHelpOutcome) => Promise<unknown>;
  /** Whether outside text began the task on the tab: it ends with the person's visit. */
  outside: (surfaceId: string) => boolean;
}

interface Shown {
  win: BrowserWindow;
  look: BotPageLook;
  /** What the tab goes back to when the window closes. */
  before: BrowserAgentControlMode;
  onKey: (event: { preventDefault: () => void }, input: Electron.Input) => void;
  page: WebContents;
  after?: () => void;
  /** Questions put on this host, and since the window opened. */
  asked: number;
  askedInAll: number;
  host: string;
  /** Takes the box that is open away, as a no. */
  dismiss?: () => void;
  onLeave: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void;
  onArrive: (event: unknown, url: string) => void;
  onFrameGone: () => void;
}

/** Electron's own event: the frame that asked is gone, or its page is. */
const CANCELLED = '-cancel-dialogs';

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return ''; }
}

export class BotPageWindow {
  private readonly shown = new Map<string, Shown>();
  private readonly opening = new Map<string, Promise<boolean>>();

  constructor(private readonly deps: BotPageWindowDeps) {}

  /** Open, or about to be. */
  isOpen(surfaceId: string): boolean {
    return this.shown.has(surfaceId) || this.opening.has(surfaceId);
  }

  /** Call for a person's click in wmux's own window only. */
  open(surfaceId: string, look: BotPageLook): Promise<boolean> {
    const there = this.shown.get(surfaceId);
    if (there) {
      there.win.show();
      there.win.focus();
      return Promise.resolve(true);
    }
    const running = this.opening.get(surfaceId);
    if (running) return running;
    const opening = this.build(surfaceId, look).finally(() => this.opening.delete(surfaceId));
    this.opening.set(surfaceId, opening);
    return opening;
  }

  private async build(surfaceId: string, look: BotPageLook): Promise<boolean> {
    const { control } = this.deps;
    const before = control.get(surfaceId).mode;
    control.apply(surfaceId, 'takeOver');
    let win: BrowserWindow | undefined;
    try {
      win = this.makeWindow();
      if (await this.fill(surfaceId, look, before, win)) return true;
    } catch (err) {
      console.warn(`[bot-page-window] ${surfaceId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (win && !win.isDestroyed()) win.destroy();
    // Handed back in wmux's window meanwhile: nothing left to let go of.
    if (control.get(surfaceId).mode === 'user') this.release(surfaceId, before);
    return false;
  }

  private makeWindow(): BrowserWindow {
    const win = new BrowserWindow({
      width: 1100,
      height: 800,
      minWidth: 480,
      minHeight: 320,
      show: false,
      fullscreenable: false,
      title: 'wmux',
      webPreferences: { preload: path.join(__dirname, 'botPagePreload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    markAuxiliaryWindow(win);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    return win;
  }

  private async fill(surfaceId: string, look: BotPageLook, before: BrowserAgentControlMode, win: BrowserWindow): Promise<boolean> {
    const { control, pages } = this.deps;
    const painted = new Promise<boolean>((resolve) => {
      win.once('ready-to-show', () => resolve(true));
      win.webContents.once('did-fail-load', () => resolve(false));
      win.webContents.once('render-process-gone', () => resolve(false));
      win.once('closed', () => resolve(false));
      setTimeout(() => resolve(false), BAR_PAINT_MS).unref?.();
    });
    const devUrl = normalizeDevServerUrl(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    if (devUrl) void win.loadURL(new URL('botPage.html', devUrl).toString());
    else void win.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/botPage.html`));

    const ready = await this.deps.awake(surfaceId).catch(() => false);
    if (!(await painted)) return false;
    for (const end = Date.now() + INPUT_END_MS; ready && this.deps.busy(surfaceId) && Date.now() < end;) {
      await new Promise((resolve) => { setTimeout(resolve, 30); });
    }
    // Handed back in wmux's window meanwhile: the bot may be at it again.
    const mine = control.get(surfaceId).mode === 'user';
    const page = ready && mine && !win.isDestroyed() ? pages.show(surfaceId, win) : null;
    if (!page) return false;
    const entry: Shown = {
      win, look, before, page, asked: 0, askedInAll: 0, host: hostOf(pages.urlOf(surfaceId)),
      onLeave: ({ isMainFrame, isSameDocument }) => {
        if (!isMainFrame || isSameDocument) return;
        entry.dismiss?.();
      },
      // Another site may ask anew; a reload, or a load that never arrives, may not.
      onArrive: (_event, url) => {
        if (hostOf(url) === entry.host) return;
        entry.host = hostOf(url);
        entry.asked = 0;
      },
      onFrameGone: () => entry.dismiss?.(),
      // Cmd/Ctrl+W is no menu item (appMenu.ts); here it closes this window.
      onKey: (event, input) => {
        if (input.type !== 'keyDown' || input.key.toLowerCase() !== 'w' || input.shift || input.alt || !(process.platform === 'darwin' ? input.meta : input.control)) return;
        event.preventDefault();
        this.close(surfaceId);
      },
    };
    this.shown.set(surfaceId, entry);
    page.on('before-input-event', entry.onKey);
    page.on('did-start-navigation', entry.onLeave);
    page.on('did-navigate', entry.onArrive);
    (page as unknown as NodeJS.EventEmitter).on(CANCELLED, entry.onFrameGone);
    win.webContents.on('render-process-gone', () => this.close(surfaceId));
    win.webContents.on('before-input-event', entry.onKey);
    win.on('resize', () => this.place(surfaceId));
    // The person's own close button: the page goes back before the window does.
    win.on('close', () => this.takeBack(surfaceId));
    win.on('closed', () => this.closed(surfaceId, entry));
    this.place(surfaceId);
    win.show();
    page.focus();
    return true;
  }

  /** The tab's address, request or words changed. */
  update(surfaceId?: string): void {
    for (const id of surfaceId ? [surfaceId] : [...this.shown.keys()]) this.place(id);
  }

  /** Hides the page, then lets the bot go on. */
  handBack(surfaceId: string, after?: () => void): void {
    const entry = this.shown.get(surfaceId);
    if (!entry) {
      // Still opening: it finds the tab handed back, and shows nothing.
      if (this.opening.has(surfaceId)) this.deps.control.apply(surfaceId, 'handBack');
      after?.();
      return;
    }
    entry.before = 'agent';
    this.close(surfaceId, after);
  }

  close(surfaceId: string, after?: () => void): void {
    const entry = this.shown.get(surfaceId);
    if (!entry) return;
    entry.after = after;
    this.takeBack(surfaceId);
    entry.win.destroy();
  }

  /** The tab is gone, and its page with it. */
  gone(surfaceId: string): void {
    const entry = this.shown.get(surfaceId);
    entry?.dismiss?.();
    entry?.win.destroy();
  }

  /**
   * A page's own alert or confirm, for the person who has it open: a box on
   * this window, in wmux's words around the page's, with no as the default.
   * Null when no person holds the page, whose questions are then the agent's.
   * Nothing waits here but the page: the box is asynchronous, and it goes away,
   * as a no, with the window, a hand back or the page itself.
   */
  ask(surfaceId: string, type: string, message: string, url: string): Promise<boolean> | null {
    const entry = this.shown.get(surfaceId);
    if (!entry || entry.win.isDestroyed() || this.deps.control.get(surfaceId).mode !== 'user') return null;
    // wmux has no box with a text field for a page's prompt().
    if (type === 'prompt' || entry.dismiss || entry.asked >= MAX_QUESTIONS || entry.askedInAll >= MAX_QUESTIONS_IN_ALL) {
      return new Promise((resolve) => { setTimeout(() => resolve(false), UNASKED_MS); });
    }
    entry.asked++;
    entry.askedInAll++;
    const { words } = entry.look;
    const only = type === 'alert';
    const gone = new AbortController();
    return new Promise<boolean>((resolve) => {
      const settle = (yes: boolean) => { entry.dismiss = undefined; resolve(yes); };
      entry.dismiss = () => { settle(false); gone.abort(); };
      dialog.showMessageBox(entry.win, {
        type: 'none',
        title: 'wmux',
        message: words.asks.replace('{host}', () => plainPageText(hostOf(url) || 'about:blank', 120)),
        detail: `“${plainPageText(message)}”`,
        buttons: only ? [words.ok] : [words.ok, words.cancel],
        defaultId: only ? 0 : 1,
        cancelId: only ? 0 : 1,
        noLink: true,
        signal: gone.signal,
      }).then(({ response }) => { if (!gone.signal.aborted) settle(!only && response === 0); }, () => { if (!gone.signal.aborted) settle(false); });
    });
  }

  registerIpc(ipcMain: Pick<IpcMain, 'on'>): void {
    const from = (event: Pick<IpcMainEvent, 'sender' | 'senderFrame'>): string | undefined => [...this.shown]
      .find(([, { win }]) => !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame)?.[0];
    ipcMain.on(BOT_BAR_IPC.ready, (event) => { const id = from(event); if (id) this.place(id); });
    ipcMain.on(BOT_BAR_IPC.act, (event, what: unknown, shown: unknown) => {
      const id = from(event);
      if (!id) return;
      if (what === 'handBack') { this.handBack(id); return; }
      if (what !== 'done' && what !== 'cancel') return;
      const request = this.deps.help(id);
      // Another request than the one they read: they get to read it first.
      if (request && request.requestId !== shown) { this.place(id); return; }
      // Told only once the page is the bot's again: its next call must not be refused.
      this.handBack(id, () => { if (request) void this.deps.answerHelp(request.requestId, what === 'done' ? 'continued' : 'cancelled'); });
    });
  }

  /** The bar's state, and the page's place below it. */
  private place(surfaceId: string): void {
    const entry = this.shown.get(surfaceId);
    if (!entry || entry.win.isDestroyed()) return;
    const help = this.deps.help(surfaceId);
    const outside = this.deps.outside(surfaceId);
    const state: BotBarState = { url: this.deps.pages.urlOf(surfaceId), look: entry.look, ...(outside && { outside }), ...(help && { request: { id: help.requestId, prompt: help.kind === 'payment' ? entry.look.words.payment : help.prompt } }) };
    entry.win.webContents.send(BOT_BAR_IPC.state, state);
    this.deps.pages.show(surfaceId, entry.win, (1 + Number(outside) + Number(!!help)) * BOT_BAR_HEIGHT);
  }

  private takeBack(surfaceId: string): void {
    const entry = this.shown.get(surfaceId);
    if (!entry) return;
    entry.dismiss?.();
    if (!entry.page.isDestroyed()) {
      entry.page.removeListener('before-input-event', entry.onKey);
      entry.page.removeListener('did-start-navigation', entry.onLeave);
      entry.page.removeListener('did-navigate', entry.onArrive);
      (entry.page as unknown as NodeJS.EventEmitter).removeListener(CANCELLED, entry.onFrameGone);
    }
    this.deps.pages.hide(surfaceId);
  }

  private closed(surfaceId: string, entry: Shown): void {
    this.shown.delete(surfaceId);
    this.release(surfaceId, entry.before);
    entry.after?.();
  }

  private release(surfaceId: string, before: BrowserAgentControlMode): void {
    if (before === 'user') return;
    this.deps.control.apply(surfaceId, 'handBack');
    if (before === 'paused') this.deps.control.apply(surfaceId, 'stop');
  }
}
