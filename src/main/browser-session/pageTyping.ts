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
import type { CdpSend, FrameWorlds } from './frameAccess';

/** The page an input is for: its contents and wmux's reads of its frames. */
export interface TypingPage {
  contents: Pick<WebContents, 'insertText' | 'sendInputEvent'>;
  send: CdpSend;
  worlds: FrameWorlds;
}

const MAX_FRAMES_DEEP = 8;
/** How long a key's arrival is waited for, so that what is read next follows it. */
const KEY_SEEN_MS = 1_000;

const OTHER_SITE = 'BROWSER_FRAME_UNREACHABLE: the field is in a frame of another site, where wmux cannot type. Nothing was typed. Ask the user to do this step (browser_request_help).';

const FOCUSED_JS = `(() => {
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  return a && (a.tagName === 'IFRAME' || a.tagName === 'FRAME') ? a : null;
})()`;

/** The world of the frame the page's focus is in; refused when that frame has
 *  a process of its own. */
async function focusedWorld({ send, worlds }: TypingPage): Promise<number> {
  let frameId = ((await send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } }).frameTree.frame.id;
  for (let depth = 0; ; depth++) {
    const world = await worlds.contextFor(frameId).catch(() => ({ unreachable: 'gone' }));
    if ('unreachable' in world) throw new Error(OTHER_SITE);
    const { contextId } = world as { contextId: number };
    const found = (await send('Runtime.evaluate', { expression: FOCUSED_JS, contextId })) as { result?: { objectId?: string } };
    const objectId = found.result?.objectId;
    if (!objectId || depth >= MAX_FRAMES_DEEP) return contextId;
    const owner = (await send('DOM.describeNode', { objectId })) as { node?: { frameId?: string } };
    void send('Runtime.releaseObject', { objectId }).catch(() => undefined);
    if (!owner.node?.frameId) return contextId;
    frameId = owner.node.frameId;
  }
}

/** Puts `text` in at the page's own caret. */
export async function insertPageText(page: TypingPage, text: string): Promise<void> {
  await focusedWorld(page);
  await page.contents.insertText(text);
}

/** One key as Electron names it. `text`: what it types, if anything. */
export interface PageKey {
  keyCode: string;
  modifiers: Array<'alt' | 'control' | 'meta' | 'shift'>;
  text?: string;
}

// Cmd+A is a macOS editing command, which a key given to the page does not
// start: done here once the page has had the key and did not take it.
const SELECT_ALL_JS = `addEventListener('keydown', (e) => { if (!e.defaultPrevented) document.execCommand('selectAll'); }, { once: true });`;

// Chromium drops the keys of a document that was never drawn (a tab opened in a
// workspace nobody has looked at), until something asks for a picture of it.
const UNDRAWN_JS = `(() => {
  if (globalThis.wmuxDrawn || performance.getEntriesByType('paint').length > 0) return false;
  return (globalThis.wmuxDrawn = true);
})()`;
/** The picture itself may never come; asking is what counts (30 ms measured). */
const DRAW_MS = 100;

// Answers once the key is up: whether the page had it.
const KEY_SEEN_JS = `void (globalThis.wmuxKeySeen = new Promise((done) => {
  let had = false;
  addEventListener('keydown', () => { had = true; }, { once: true, capture: true });
  addEventListener('keyup', () => done(true), { once: true, capture: true });
  setTimeout(() => done(had), ${KEY_SEEN_MS});
}))`;

/** Presses and releases one key in the page. */
export async function pressPageKey(page: TypingPage, key: PageKey): Promise<void> {
  const contextId = await focusedWorld(page);
  const { keyCode, modifiers, text } = key;
  const undrawn = (await page.send('Runtime.evaluate', { expression: UNDRAWN_JS, contextId, returnByValue: true })) as { result?: { value?: unknown } };
  if (undrawn.result?.value === true) {
    void page.send('Page.captureScreenshot', { clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, DRAW_MS));
  }
  // In place before the key goes, so that its arrival is not missed.
  const selectAll = process.platform === 'darwin' && keyCode.toLowerCase() === 'a' && modifiers.join() === 'meta';
  await page.send('Runtime.evaluate', { expression: `${selectAll ? SELECT_ALL_JS : ''}${KEY_SEEN_JS}`, contextId });
  page.contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  if (text !== undefined) page.contents.sendInputEvent({ type: 'char', keyCode: text, modifiers });
  page.contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  const seen = page.send('Runtime.evaluate', { expression: 'globalThis.wmuxKeySeen', contextId, awaitPromise: true, returnByValue: true })
    .then((reply) => (reply as { result?: { value?: unknown } } | null)?.result?.value, () => undefined); // The key took the page elsewhere.
  // A page that stopped on its own dialog does not answer until that closes.
  let timer: NodeJS.Timeout | undefined;
  const had = await Promise.race([seen, new Promise((resolve) => { timer = setTimeout(resolve, KEY_SEEN_MS + 500); })]);
  clearTimeout(timer);
  if (had === false) throw new Error('BROWSER_KEY_NOT_SEEN: the page gave no sign of the key. Look at the page (browser_snapshot) before pressing it again.');
}
