// Text and keys for an in-app tab, given to that page itself.
//
// The debugger's Input.insertText and Input.dispatchKeyEvent go to whatever has
// the focus in the window the page is in, and the page is one of several things
// there. The two calls used here name the page instead, whether it has the focus or not, so there is
// nothing to check first and nothing that can change in between. A page sees
// the same events either way (measured on Electron 45). Every way to type into
// an in-app tab ends here; nothing else may send those two debugger commands.
//
// They do not reach a frame of another site, which has a process of its own.
// Such a frame gets a debugger session of its own, and the same two commands
// sent on that session stay in the frame, whatever has the focus (measured).
import type { Debugger, WebContents } from 'electron';
import { FrameWorlds, inWorld, type CdpSend } from './frameAccess';

/** The page an input is for: its contents and wmux's reads of its frames. */
export interface TypingPage {
  contents: Pick<WebContents, 'insertText' | 'sendInputEvent' | 'setIgnoreMenuShortcuts'>;
  /** With `sessionId`: to a session attached to one of the page's frames. */
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>;
  worlds: FrameWorlds;
  frames: FrameSessions;
  /** Throws once the user has stopped the action this input is part of. Called
   *  right before what types; a key that is down is always let go. */
  stopIfHeld: () => void;
  /** Told before anything is typed into a password field. */
  onPassword?: () => void;
}

/** The debugger sessions of a page's frames that have a process of their own.
 *  Chrome hands them out only by itself (auto-attach), so they are kept as they
 *  come and go. One per page. */
export class FrameSessions {
  private readonly byFrame = new Map<string, string>();
  /** The sessions told to hand out their frames'; '' is the page's own. */
  private readonly asked = new Set<string>();
  /** Counts detaches: an answer from before one says nothing about now. */
  private epoch = 0;

  /** Done to each frame before any of its scripts run (`prepareEach`). */
  private prepare?: (sessionId: string) => Promise<unknown>;

  constructor(private readonly dbg: Pick<Debugger, 'on' | 'sendCommand'>) {
    dbg.on('message', (_event, method, params: { sessionId?: string; targetInfo?: { targetId?: string } }) => {
      if (method === 'Target.attachedToTarget' && params.sessionId && params.targetInfo?.targetId) {
        this.byFrame.set(params.targetInfo.targetId, params.sessionId);
        if (this.prepare) void this.prepared(params.sessionId, this.prepare);
      } else if (method === 'Target.detachedFromTarget' && params.sessionId) {
        this.asked.delete(params.sessionId);
        for (const [frameId, id] of this.byFrame) if (id === params.sessionId) this.byFrame.delete(frameId);
      }
    });
    dbg.on('detach', () => { this.epoch++; this.byFrame.clear(); this.asked.clear(); });
  }

  /** The session of `frameId`, a frame in the page `parent` speaks to. */
  async of(frameId: string, parent = ''): Promise<string | undefined> {
    await this.ask(parent);
    return this.byFrame.get(frameId);
  }

  /** The sessions of all frames of another site there are now. */
  all(): string[] {
    return [...this.byFrame.values()];
  }

  /** Has every frame of another site, however deep, wait for `prepare` before
   *  its scripts run. Call before the page loads anything. */
  async prepareEach(prepare: (sessionId: string) => Promise<unknown>): Promise<void> {
    this.prepare = prepare;
    await this.ask('');
  }

  private async prepared(sessionId: string, prepare: (sessionId: string) => Promise<unknown>): Promise<void> {
    // A frame that went meanwhile answers with an error; one that is left waiting never shows.
    await Promise.all([prepare(sessionId), this.ask(sessionId)]).catch(() => undefined);
    await this.dbg.sendCommand('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
  }

  private async ask(parent: string): Promise<void> {
    if (this.asked.has(parent)) return;
    const { epoch } = this;
    const params = { autoAttach: true, waitForDebuggerOnStart: !!this.prepare, flatten: true, filter: [{ type: 'iframe' }] };
    // The frames there are now are told before the answer comes.
    await (parent ? this.dbg.sendCommand('Target.setAutoAttach', params, parent) : this.dbg.sendCommand('Target.setAutoAttach', params));
    if (epoch === this.epoch) this.asked.add(parent);
  }
}

const sessionsOf = new WeakMap<WebContents, FrameSessions>();

/** The one FrameSessions of a page: its settings are the page's, not a caller's. */
export function frameSessionsOf(wc: WebContents): FrameSessions {
  let frames = sessionsOf.get(wc);
  if (!frames) sessionsOf.set(wc, frames = new FrameSessions(wc.debugger));
  return frames;
}

const MAX_FRAMES_DEEP = 8;
/** How long a key's arrival is waited for, so that what is read next follows it. */
const KEY_SEEN_MS = 1_000;

const OTHER_SITE = 'BROWSER_FRAME_UNREACHABLE: the field is in a frame wmux cannot reach. Nothing was typed. Ask the user to do this step (browser_request_help).';
const NO_FIELD = 'BROWSER_NOTHING_FOCUSED: no field in the page has the focus, or it cannot be typed in. Nothing was typed. Click the field first.';
const CLOSED_PART = 'BROWSER_NOTHING_FOCUSED: the focus is inside a part of the page that does not show its inside (a closed shadow root), so wmux cannot tell whether a field has it. Nothing was typed. Ask the user to do this step (browser_request_help).';

const ACTIVE_JS = `(() => {
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  return a;
})()`;
const FOCUSED_FRAME_JS = `((a) => (a && (a.tagName === 'IFRAME' || a.tagName === 'FRAME') ? a : null))(${ACTIVE_JS})`;
const TAKES_TEXT_JS = `((a) => {
  if (!a) return 'no';
  if (a.isContentEditable || (/^(?:INPUT|TEXTAREA)$/.test(a.tagName) && !a.disabled && !a.readOnly)) return a.type === 'password' ? 'password' : 'yes';
  return a.tagName.includes('-') && !a.shadowRoot ? 'closed' : 'no';
})(${ACTIVE_JS})`;

/** The frame the page's focus is in: its world, and how it is spoken to. */
interface Focused {
  contextId: number;
  send: CdpSend;
  /** In a process of its own, spoken to on a session of its own. */
  apart: boolean;
}

/** Runs `use` with the frame that has the page's focus. */
async function inFocusedFrame<T>(page: TypingPage, use: (focused: Focused) => Promise<T>, sessionId?: string): Promise<T> {
  const send: CdpSend = (method, params) => page.send(method, params, sessionId);
  const worlds = sessionId === undefined ? page.worlds : new FrameWorlds(send);
  let frameId = ((await send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } }).frameTree.frame.id;
  for (let depth = 0; ; depth++) {
    const at = await inWorld(worlds, frameId, undefined, async (contextId) => {
      const found = (await send('Runtime.evaluate', { expression: FOCUSED_FRAME_JS, contextId })) as { result?: { objectId?: string } };
      return { contextId, objectId: found.result?.objectId };
    }).catch((err: unknown) => {
      if (/FRAME_GONE/.test(String(err))) return { unreachable: 'gone' };
      throw err;
    });
    if ('unreachable' in at) break;
    const { contextId, objectId } = at;
    if (!objectId || depth >= MAX_FRAMES_DEEP) return use({ contextId, send, apart: sessionId !== undefined });
    const owner = (await send('DOM.describeNode', { objectId })) as { node?: { frameId?: string } };
    void send('Runtime.releaseObject', { objectId }).catch(() => undefined);
    if (!owner.node?.frameId) throw new Error(OTHER_SITE);
    frameId = owner.node.frameId;
  }
  // A frame in another process is a target of its own, under the same id.
  const own = await page.frames.of(frameId, sessionId);
  // The same one again: that frame's own document cannot be read.
  if (!own || own === sessionId) throw new Error(OTHER_SITE);
  return inFocusedFrame(page, use, own);
}

/** Puts `text` in at the page's own caret. Only where a field has the focus:
 *  Electron ends the page's process when nothing in it does. */
export function insertPageText(page: TypingPage, text: string): Promise<void> {
  return inFocusedFrame(page, async ({ contextId, send, apart }) => {
    const takes = (await send('Runtime.evaluate', { expression: TAKES_TEXT_JS, contextId, returnByValue: true })) as { result?: { value?: unknown } };
    if (takes.result?.value === 'password') page.onPassword?.();
    else if (takes.result?.value !== 'yes') throw new Error(takes.result?.value === 'closed' ? CLOSED_PART : NO_FIELD);
    // Not document.execCommand: an editor that works from `beforeinput` gets none from it.
    page.stopIfHeld();
    if (apart) await send('Input.insertText', { text });
    else await page.contents.insertText(text);
  });
}

/** One key as Electron names it. `text`: what it types, if anything. */
export interface PageKey {
  keyCode: string;
  modifiers: Array<'alt' | 'control' | 'meta' | 'shift'>;
  text?: string;
  /** The same key as the debugger names it: key, code, modifiers. */
  cdp: Record<string, unknown>;
}

// The Cmd shortcuts macOS turns into editing commands, which a key given to the
// page does not start: run in the page, unless it takes the key for itself.
const MAC_EDITS: Record<string, string> = { a: 'selectAll', z: 'undo', 'shift+z': 'redo' };
// Not these: the clipboard is the person's.
const MAC_CLIPBOARD: Record<string, string> = {
  c: 'Cmd+C does not copy in an in-app tab. Nothing was pressed. Read the text instead (browser_snapshot).',
  x: 'Cmd+X does not cut in an in-app tab. Nothing was pressed. Read the text instead (browser_snapshot), then press Backspace.',
  v: 'Cmd+V does not paste in an in-app tab. Nothing was pressed. Type the text instead (browser_type).',
};
MAC_CLIPBOARD['shift+v'] = MAC_CLIPBOARD.v;

function macEdit({ keyCode, modifiers }: PageKey): string | undefined {
  if (process.platform !== 'darwin' || !modifiers.includes('meta') || modifiers.some((m) => m === 'alt' || m === 'control')) return undefined;
  const key = (modifiers.includes('shift') ? 'shift+' : '') + keyCode.toLowerCase();
  if (MAC_CLIPBOARD[key]) throw new Error(`BROWSER_KEY_UNSUPPORTED: ${MAC_CLIPBOARD[key]}`);
  return MAC_EDITS[key];
}

/** Pages a key of ours is being given to right now. The app's own shortcuts on
 *  a tab (page zoom) are for the person's keys and leave these alone. */
const pressing = new WeakSet<object>();
export const isPageKey = (contents: object): boolean => pressing.has(contents);

// Chromium drops the keys of a document that was never drawn (a tab opened in a
// workspace nobody has looked at), until something asks for a picture of it.
const UNDRAWN_JS = `(() => {
  if (globalThis.wmuxDrawn || performance.getEntriesByType('paint').length > 0) return false;
  return (globalThis.wmuxDrawn = true);
})()`;
/** The picture itself may never come; asking is what counts (30 ms measured). */
const DRAW_MS = 100;

// Answers once the key is up: whether the page had it.
const keySeenJs = (ms: number, edit: string | undefined): string => `void (globalThis.wmuxKeySeen = new Promise((done) => {
  let had = false;
  const down = () => { had = true; };
  const edit = (e) => { if (!e.defaultPrevented) document.execCommand('${edit ?? ''}'); };
  const end = (seen) => {
    removeEventListener('keydown', down, true);
    removeEventListener('keyup', up, true);
    removeEventListener('keydown', edit);
    done(seen);
  };
  const up = () => end(true);
  addEventListener('keydown', down, true);
  addEventListener('keyup', up, true);
  ${edit ? "addEventListener('keydown', edit);" : ''}
  setTimeout(() => end(had), ${ms});
}))`;

/** How long the menu stays off after a key the page gave no sign of: it may
 *  still come back unused once the page answers again. */
const LATE_MS = 10_000;
const menuOff = new WeakMap<object, number>();

/** A key the page does not use must not become one of the app's menu shortcuts.
 *  Off from the first of several presses to the last. */
function keepFromMenu(contents: TypingPage['contents']): (late: boolean) => void {
  const change = (by: 1 | -1) => {
    const count = (menuOff.get(contents) ?? 0) + by;
    menuOff.set(contents, count);
    try { contents.setIgnoreMenuShortcuts(count > 0); } catch { /* the tab has closed */ }
  };
  change(1);
  return (late) => {
    if (late) setTimeout(() => change(-1), LATE_MS).unref();
    else change(-1);
  };
}

/**
 * Presses one key in the page and releases it, `holdMs` later. False when the
 * page gave no sign of the key: it may have acted on it all the same (a page
 * can hide a key's events from everyone else).
 */
export function pressPageKey(page: TypingPage, key: PageKey, holdMs = 0): Promise<boolean> {
  const { contents } = page;
  const { keyCode, modifiers, text, cdp } = key;
  const edit = macEdit(key);
  return inFocusedFrame(page, async ({ contextId, send, apart }) => {
    const undrawn = (await send('Runtime.evaluate', { expression: UNDRAWN_JS, contextId, returnByValue: true })) as { result?: { value?: unknown } };
    if (undrawn.result?.value === true) {
      void page.send('Page.captureScreenshot', { clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, DRAW_MS));
    }
    if (page.onPassword && text !== undefined) {
      const takes = (await send('Runtime.evaluate', { expression: TAKES_TEXT_JS, contextId, returnByValue: true })) as { result?: { value?: unknown } };
      if (takes.result?.value === 'password') page.onPassword();
    }
    // In place before the key goes, so that its arrival is not missed.
    await send('Runtime.evaluate', { expression: keySeenJs(KEY_SEEN_MS + holdMs, edit), contextId });
    // Not waited for on a frame's session: a page that opens a dialog on the key
    // answers only once it closes, and one the key takes elsewhere never does.
    let failed = false;
    const give = (type: 'keyDown' | 'keyUp'): void => {
      if (apart) {
        void send('Input.dispatchKeyEvent', { ...cdp, type, ...(type === 'keyDown' && text !== undefined && { text, unmodifiedText: text }) }).catch(() => { if (type === 'keyDown') failed = true; });
        return;
      }
      pressing.add(contents);
      try {
        contents.sendInputEvent({ type, keyCode, modifiers });
        if (type === 'keyDown' && text !== undefined) contents.sendInputEvent({ type: 'char', keyCode: text, modifiers });
      } finally {
        pressing.delete(contents);
      }
    };
    page.stopIfHeld();
    let had: unknown;
    let timedOut = false;
    const menuBack = keepFromMenu(contents);
    try {
      give('keyDown');
      if (holdMs > 0) await new Promise((resolve) => setTimeout(resolve, holdMs));
      give('keyUp');
      const seen = send('Runtime.evaluate', { expression: 'globalThis.wmuxKeySeen', contextId, awaitPromise: true, returnByValue: true })
        .then((reply) => (reply as { result?: { value?: unknown } } | null)?.result?.value, () => undefined); // The key took the page elsewhere.
      let timer: NodeJS.Timeout | undefined;
      had = await Promise.race([seen, new Promise((resolve) => { timer = setTimeout(() => { timedOut = true; resolve(undefined); }, KEY_SEEN_MS + 500); })]);
      clearTimeout(timer);
    } finally {
      menuBack(had === false || timedOut);
    }
    return had === true || (had !== false && !failed);
  });
}
