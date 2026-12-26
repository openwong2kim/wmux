// The keyboard of an in-app tab's page.
//
// Playwright's own keyboard reaches an in-app tab through the app's window, so
// whatever has the focus there gets the key. Main gives text and keys to the
// tab itself (main/browser-session/pageTyping.ts). The engine therefore swaps
// the keyboard of every page it hands out for such a tab: a tool types with
// `page.keyboard` as on any page, and cannot go round this by forgetting it.
//
// Playwright's fill() types too, below that keyboard: tools call fillElement.
import type { Page } from 'playwright-core';
import { taggedFailure } from './resultTrailer';
import { sendScopedBrowserRpc, type BrowserTargetScope } from './browserScope';

/** The scope of the latest call each in-app page was handed out for. */
const tabs = new WeakMap<object, BrowserTargetScope>();

/** Whether `page` is a tab of the built-in browser. */
export const isInAppTab = (page: object): boolean => tabs.has(page);

/**
 * The modifiers Playwright takes for held, which it tells with every mouse
 * event. Its own way to change them presses the key too, and that goes through
 * the app's window. Undefined when this Playwright keeps them elsewhere.
 */
function toldModifiers(page: Page): Set<string> | undefined {
  try {
    const inner = page as unknown as { _connection?: { toImpl?: (o: unknown) => { keyboard?: { _pressedModifiers?: unknown } } | undefined } };
    const told = inner._connection?.toImpl?.(page)?.keyboard?._pressedModifiers;
    return told instanceof Set ? told as Set<string> : undefined;
  } catch {
    return undefined;
  }
}

/** What a key types on its own; everything else is put in as text. */
const TYPED_BY_A_KEY = /^[\x20-\x7e\r\n]$/;

async function sendKey(page: Page, key: string, holdMs?: number): Promise<string | undefined> {
  const named = key === '\n' || key === '\r' ? 'Enter' : key.replace('ControlOrMeta', process.platform === 'darwin' ? 'Meta' : 'Control');
  const said = await sendScopedBrowserRpc<{ note?: string } | null>('browser.press.cdp', tabs.get(page) as BrowserTargetScope, { key: named, ...(holdMs && { holdMs: Math.round(holdMs) }) });
  return said?.note;
}

/** Types one character in an in-app tab, its key held for `holdMs`. False for
 *  any other page, where nothing was done. */
export async function typeCharInTab(page: Page, char: string, holdMs?: number): Promise<boolean> {
  if (!tabs.has(page)) return false;
  if (TYPED_BY_A_KEY.test(char)) await sendKey(page, char, holdMs);
  else await page.keyboard.insertText(char);
  return true;
}

/** Sends what `page` types to the in-app tab itself. */
export function typeThroughMain(page: Page, scope: BrowserTargetScope): void {
  const known = tabs.has(page);
  tabs.set(page, scope);
  if (known) return;
  // A modifier is held for the mouse: its events say so, and no key is pressed.
  // Any other key held across calls would go through the app's window.
  const down = async (key: string): Promise<void> => {
    const told = /^(?:Alt|Control|Meta|Shift)$/.test(key) ? toldModifiers(page) : undefined;
    if (!told) throw taggedFailure('not_supported', `${key} cannot be held down in an in-app tab. Nothing was done: do it without modifiers, or use the chrome backend.`, 'none');
    told.add(key);
  };
  Object.assign(page.keyboard, {
    // Answers main's note about the press, if it has one.
    press: (key: string) => sendKey(page, key),
    insertText: async (text: string) => {
      if (text !== '') await sendScopedBrowserRpc('browser.type.cdp', tabs.get(page) as BrowserTargetScope, { text });
    },
    type: async (text: string) => { for (const char of text) await typeCharInTab(page, char); },
    down,
    // On a page that is gone nothing is held any more.
    up: async (key: string) => { toldModifiers(page)?.delete(key); },
  });
}

interface Fillable {
  fill(value: string): Promise<void>;
  evaluate<R, A = undefined>(fn: (node: Element, arg: A) => R, arg?: A): Promise<R>;
}

/** How long a field may take to become one that can be typed in. */
const EDITABLE_MS = 10_000;

/** `el.fill(value)`, typed through the page's keyboard in an in-app tab. */
export async function fillElement(page: Page, el: Fillable, value: string): Promise<void> {
  if (!tabs.has(page)) return el.fill(value);
  const select = () => el.evaluate((named, text) => {
    // A label stands for its field, as in fill().
    const isField = (n: Element) => /^(?:INPUT|TEXTAREA|SELECT)$/.test(n.nodeName) || (n as HTMLElement).isContentEditable;
    const node = isField(named) ? named : (named.closest('label')?.control ?? named);
    const field = node as HTMLInputElement;
    const type = node.nodeName === 'INPUT' ? field.type : '';
    if (!isField(node) || node.nodeName === 'SELECT') return 'no field';
    // Set as a value, not typed (or refused by fill() itself): no keyboard.
    if (/^(?:color|date|datetime-local|month|range|time|week|button|checkbox|file|hidden|image|radio|reset|submit)$/.test(type)) return 'value';
    if (type === 'number' && Number.isNaN(Number(text))) return 'not a number';
    if (field.disabled || field.readOnly) return 'closed';
    field.focus();
    const root = node.getRootNode() as Document | ShadowRoot;
    if (root.activeElement !== node && !node.contains(root.activeElement)) return 'closed';
    node.ownerDocument.execCommand('selectAll');
    if (text === '') node.ownerDocument.execCommand('delete');
    return type === 'number' ? 'number' : 'ready';
  }, value);
  let ready = await select();
  for (const until = Date.now() + EDITABLE_MS; ready === 'closed' && Date.now() < until; ready = await select()) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (ready === 'value') return el.fill(value);
  // The words fill() has for it, which its callers know.
  if (ready === 'no field') throw taggedFailure('element_not_interactable', 'Element is not an <input>, <textarea> or [contenteditable] element. Nothing was typed.', 'none');
  if (ready === 'not a number') throw taggedFailure('invalid_params', 'Cannot type text into input[type=number]. Nothing was typed.', 'none');
  if (ready === 'closed') throw taggedFailure('element_not_interactable', 'The field is disabled, read-only or did not take the focus. Nothing was typed.', 'none');
  await page.keyboard.insertText(ready === 'number' ? value.trim() : value);
}
