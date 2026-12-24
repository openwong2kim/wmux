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

const HELD_KEYS = /^(?:Shift|Control|Alt|Meta|ControlOrMeta)(?:Left|Right)?$/;

/** Sends what `page` types to the in-app tab itself. */
export function typeThroughMain(page: Page, scope: BrowserTargetScope): void {
  const known = tabs.has(page);
  tabs.set(page, scope);
  if (known) return;
  const now = () => tabs.get(page) as BrowserTargetScope;
  const press = async (key: string): Promise<void> => {
    const named = key === '\n' || key === '\r' ? 'Enter' : key.replace('ControlOrMeta', process.platform === 'darwin' ? 'Meta' : 'Control');
    await sendScopedBrowserRpc('browser.press.cdp', now(), { key: named });
  };
  const insertText = async (text: string): Promise<void> => {
    if (text !== '') await sendScopedBrowserRpc('browser.type.cdp', now(), { text });
  };
  Object.assign(page.keyboard, {
    press,
    insertText,
    type: async (text: string) => { for (const char of text) await press(char); },
    // A key held across other calls has no way to the tab. One that types is
    // pressed and released here, so its release later has nothing left to do.
    down: async (key: string) => {
      if (HELD_KEYS.test(key)) {
        throw taggedFailure('not_supported', `${key} cannot be held down in an in-app tab. Nothing was done: do it without modifiers, or use the chrome backend.`, 'none');
      }
      await press(key);
    },
    up: async () => undefined,
  });
}

interface Fillable {
  fill(value: string): Promise<void>;
  evaluate<R>(fn: (node: Element) => R): Promise<R>;
}

/** `el.fill(value)`, typed through the page's keyboard in an in-app tab. */
export async function fillElement(page: Page, el: Fillable, value: string): Promise<void> {
  if (!tabs.has(page)) return el.fill(value);
  const ready = await el.evaluate((node) => {
    const field = node as HTMLInputElement;
    const isInput = node.nodeName === 'INPUT';
    // Set as a value, not typed: fill() needs no keyboard for these.
    if (isInput && /^(?:color|date|datetime-local|month|range|time|week)$/.test(field.type)) return 'value';
    if (isInput && /^(?:button|checkbox|file|hidden|image|radio|reset|submit)$/.test(field.type)) return 'value';
    if (!isInput && node.nodeName !== 'TEXTAREA' && !(node as HTMLElement).isContentEditable) return 'value';
    if (field.disabled || field.readOnly) return 'closed';
    node.scrollIntoView({ block: 'nearest' });
    field.focus();
    const root = node.getRootNode() as Document | ShadowRoot;
    if (root.activeElement !== node && !node.contains(root.activeElement)) return 'closed';
    node.ownerDocument.execCommand('selectAll');
    return 'typed';
  });
  // Nothing to type into: fill() sets the value, or says what is wrong.
  if (ready === 'value') return el.fill(value);
  if (ready !== 'typed') {
    throw taggedFailure('element_not_interactable', 'The field is disabled, read-only or did not take the focus. Nothing was typed.', 'none');
  }
  if (value !== '') return page.keyboard.insertText(value);
  await el.evaluate((node) => { node.ownerDocument.execCommand('delete'); });
}
