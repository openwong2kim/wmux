// Text and keys for an in-app tab, given to that page itself.
//
// The debugger's Input.insertText and Input.dispatchKeyEvent go to whatever has
// the focus in the window the page is in, and the page is one of several things
// there. The two calls used here name the page instead, whether it has the focus or not, so there is
// nothing to check first and nothing that can change in between. A page sees
// the same events either way (measured on Electron 45). Every way to type into
// an in-app tab ends here; nothing else may send those two debugger commands.
//
// One place is out of their reach: a frame of another site, which has a process
// of its own: refused, never sent somewhere else.
import type { WebContents } from 'electron';
import { inWorld, type CdpSend, type FrameWorlds } from './frameAccess';

/** The page an input is for: its contents and wmux's reads of its frames. */
export interface TypingPage {
  contents: Pick<WebContents, 'insertText' | 'sendInputEvent' | 'setIgnoreMenuShortcuts'>;
  send: CdpSend;
  worlds: FrameWorlds;
}

const MAX_FRAMES_DEEP = 8;
/** How long a key's arrival is waited for, so that what is read next follows it. */
const KEY_SEEN_MS = 1_000;

const OTHER_SITE = 'BROWSER_FRAME_UNREACHABLE: the field is in a frame of another site, where wmux cannot type. Nothing was typed. Ask the user to do this step (browser_request_help).';

const NO_FIELD = 'BROWSER_NOTHING_FOCUSED: no field in the page has the focus, or it cannot be typed in. Nothing was typed. Click the field first.';

const ACTIVE_JS = `(() => {
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  return a;
})()`;
const FOCUSED_FRAME_JS = `((a) => (a && (a.tagName === 'IFRAME' || a.tagName === 'FRAME') ? a : null))(${ACTIVE_JS})`;
const TAKES_TEXT_JS = `((a) => !!a && (a.isContentEditable || (/^(?:INPUT|TEXTAREA)$/.test(a.tagName) && !a.disabled && !a.readOnly)))(${ACTIVE_JS})`;

/** The world of the frame the page's focus is in; refused when that frame has
 *  a process of its own. */
async function focusedWorld({ send, worlds }: TypingPage): Promise<number> {
  let frameId = ((await send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } }).frameTree.frame.id;
  for (let depth = 0; ; depth++) {
    const at = await inWorld(worlds, frameId, undefined, async (contextId) => {
      const found = (await send('Runtime.evaluate', { expression: FOCUSED_FRAME_JS, contextId })) as { result?: { objectId?: string } };
      return { contextId, objectId: found.result?.objectId };
    }).catch((err: unknown) => {
      if (/FRAME_GONE/.test(String(err))) return { unreachable: 'gone' };
      throw err;
    });
    if ('unreachable' in at) throw new Error(OTHER_SITE);
    const { contextId, objectId } = at;
    if (!objectId || depth >= MAX_FRAMES_DEEP) return contextId;
    const owner = (await send('DOM.describeNode', { objectId })) as { node?: { frameId?: string } };
    void send('Runtime.releaseObject', { objectId }).catch(() => undefined);
    if (!owner.node?.frameId) return contextId;
    frameId = owner.node.frameId;
  }
}

/** Puts `text` in at the page's own caret. Only where a field has the focus:
 *  Electron ends the page's process when nothing in it does. */
export async function insertPageText(page: TypingPage, text: string): Promise<void> {
  const contextId = await focusedWorld(page);
  const takes = (await page.send('Runtime.evaluate', { expression: TAKES_TEXT_JS, contextId, returnByValue: true })) as { result?: { value?: unknown } };
  if (takes.result?.value !== true) throw new Error(NO_FIELD);
  await page.contents.insertText(text);
}

/** One key as Electron names it. `text`: what it types, if anything. */
export interface PageKey {
  keyCode: string;
  modifiers: Array<'alt' | 'control' | 'meta' | 'shift'>;
  text?: string;
}

// The Cmd shortcuts macOS turns into editing commands, which a key given to the
// page does not start: run in the page, unless it takes the key for itself.
const MAC_EDITS: Record<string, string> = { a: 'selectAll', c: 'copy', x: 'cut', z: 'undo', 'shift+z': 'redo' };

function macEdit({ keyCode, modifiers }: PageKey): string | undefined {
  if (process.platform !== 'darwin' || !modifiers.includes('meta') || modifiers.some((m) => m === 'alt' || m === 'control')) return undefined;
  const key = (modifiers.includes('shift') ? 'shift+' : '') + keyCode.toLowerCase();
  if (key === 'v') throw new Error('BROWSER_KEY_UNSUPPORTED: Cmd+V does not paste in an in-app tab. Nothing was pressed. Type the text instead (browser_type).');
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

/** Presses one key in the page and releases it, `holdMs` later. */
export async function pressPageKey(page: TypingPage, key: PageKey, holdMs = 0): Promise<void> {
  const { contents, send } = page;
  const { keyCode, modifiers, text } = key;
  const edit = macEdit(key);
  const contextId = await focusedWorld(page);
  const undrawn = (await send('Runtime.evaluate', { expression: UNDRAWN_JS, contextId, returnByValue: true })) as { result?: { value?: unknown } };
  if (undrawn.result?.value === true) {
    void send('Page.captureScreenshot', { clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, DRAW_MS));
  }
  // In place before the key goes, so that its arrival is not missed.
  await send('Runtime.evaluate', { expression: keySeenJs(KEY_SEEN_MS + holdMs, edit), contextId });
  const give = (event: Parameters<WebContents['sendInputEvent']>[0]) => {
    pressing.add(contents);
    try { contents.sendInputEvent(event); } finally { pressing.delete(contents); }
  };
  let had: unknown;
  // A key the page does not use must not become one of the app's menu shortcuts.
  contents.setIgnoreMenuShortcuts(true);
  try {
    give({ type: 'keyDown', keyCode, modifiers });
    try {
      if (text !== undefined) give({ type: 'char', keyCode: text, modifiers });
      if (holdMs > 0) await new Promise((resolve) => setTimeout(resolve, holdMs));
    } finally {
      give({ type: 'keyUp', keyCode, modifiers });
    }
    const seen = send('Runtime.evaluate', { expression: 'globalThis.wmuxKeySeen', contextId, awaitPromise: true, returnByValue: true })
      .then((reply) => (reply as { result?: { value?: unknown } } | null)?.result?.value, () => undefined); // The key took the page elsewhere.
    // A page that stopped on its own dialog does not answer until that closes.
    let timer: NodeJS.Timeout | undefined;
    had = await Promise.race([seen, new Promise((resolve) => { timer = setTimeout(resolve, KEY_SEEN_MS + 500); })]);
    clearTimeout(timer);
  } finally {
    try { contents.setIgnoreMenuShortcuts(false); } catch { /* the tab was closed by the key */ }
  }
  if (had === false) throw new Error('BROWSER_KEY_NOT_SEEN: the page gave no sign of the key. Look at the page (browser_snapshot) before pressing it again.');
}
