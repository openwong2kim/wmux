// What a person typed into a bot's page they had open is not for the bot.
//
// From the moment they open it, everything a bot's worker reads there shows a
// field only as filled or empty, until the page has gone to a document the
// person never had. The reading scripts stay as they are: they run in a world
// of their own on the page, where the built-in getters answer that way. The
// page's own scripts have theirs, and notice nothing.
//
// Not covered: what the page itself writes out from a field into its text, and
// which boxes are ticked.
import type { WebContents } from 'electron';
import { addressWithoutQuery } from '../../shared/botPages';
import { evaluateInFrame, FrameWorlds, listChildFrames, type CdpSend } from './frameAccess';
import { frameSessionsOf } from './pageTyping';

interface Marks {
  /** The person has the page open. */
  shown: boolean;
  /** The document there now is one they had. */
  now: boolean;
  /** Where they were in it. Going back brings what they typed back too. */
  visited: Set<string>;
}

const marks = new WeakMap<WebContents, Marks>();

/** Call when a person opens a bot's page, before it shows. */
export function personOpens(page: WebContents): void {
  let m = marks.get(page);
  if (!m) {
    const made: Marks = m = { shown: true, now: true, visited: new Set() };
    marks.set(page, made);
    const at = (url: string): string => addressWithoutQuery(url);
    page.on('did-navigate', (_event, url) => {
      if (made.shown) made.visited.add(at(url));
      made.now = made.shown || made.visited.has(at(url));
    });
    // The same document under another address: what is typed in it stays.
    page.on('did-navigate-in-page', (_event, url, isMainFrame) => { if (isMainFrame && made.now) made.visited.add(at(url)); });
  }
  m.shown = m.now = true;
  m.visited.add(addressWithoutQuery(page.mainFrame.url));
}

/** Call when they give it back. What they typed stays masked. */
export function personLeaves(page: WebContents): void {
  const m = marks.get(page);
  if (m) m.shown = false;
}

export function readsMasked(page: WebContents): boolean {
  return marks.get(page)?.now === true;
}

/** Runs once in the masked world of each document, before anything else does. */
export function maskFields(filled: string): void {
  const world = globalThis as unknown as { __wmuxMasked?: true };
  if (world.__wmuxMasked) return;
  world.__wmuxMasked = true;
  const SAYS_NOTHING = ['button', 'submit', 'reset', 'image', 'checkbox', 'radio'];
  /** What an agent's script put in through this world it may read back. */
  const own = new WeakMap<object, string>();
  const descriptor = (proto: object, name: string): PropertyDescriptor | undefined => Object.getOwnPropertyDescriptor(proto, name);
  const mask = (text: unknown): string => (text ? filled : '');
  const field = (proto: object, except: (el: HTMLInputElement) => boolean): void => {
    const { get, set } = descriptor(proto, 'value')!;
    Object.defineProperty(proto, 'value', {
      configurable: true,
      enumerable: true,
      get(this: HTMLInputElement) {
        const real = get!.call(this) as string;
        return except(this) || own.get(this) === real ? real : mask(real);
      },
      set(this: HTMLInputElement, next: string) {
        set!.call(this, next);
        own.set(this, get!.call(this) as string);
      },
    });
  };
  const plain = (el: HTMLInputElement): boolean => SAYS_NOTHING.includes(el.type);
  field(HTMLInputElement.prototype, plain);
  field(HTMLTextAreaElement.prototype, () => false);
  field(HTMLSelectElement.prototype, () => false);
  const says = (proto: object, name: string, value: (el: HTMLInputElement, real: unknown) => unknown): void => {
    const d = descriptor(proto, name);
    if (d?.get) Object.defineProperty(proto, name, { ...d, get(this: HTMLInputElement) { return value(this, d.get!.call(this)); } });
  };
  // A page may keep the attribute in step with what is typed.
  says(HTMLInputElement.prototype, 'defaultValue', (el, real) => (plain(el) ? real : mask(real)));
  says(HTMLTextAreaElement.prototype, 'defaultValue', (_el, real) => mask(real));
  says(HTMLTextAreaElement.prototype, 'textLength', () => 0);
  says(HTMLInputElement.prototype, 'valueAsNumber', () => NaN);
  says(HTMLInputElement.prototype, 'valueAsDate', () => null);
  says(HTMLInputElement.prototype, 'files', () => null);
  says(HTMLSelectElement.prototype, 'selectedIndex', () => -1);
  says(HTMLSelectElement.prototype, 'selectedOptions', () => []);
  says(HTMLOptionElement.prototype, 'selected', () => false);
  const attribute = Element.prototype.getAttribute;
  Element.prototype.getAttribute = function (this: Element, name: string) {
    const real = attribute.call(this, name);
    return real && String(name).toLowerCase() === 'value' && this instanceof HTMLInputElement && !plain(this) ? filled : real;
  };
  const attributeNode = Element.prototype.getAttributeNode;
  Element.prototype.getAttributeNode = function (this: Element, name: string) {
    return String(name).toLowerCase() === 'value' && this instanceof HTMLInputElement && !plain(this) ? null : attributeNode.call(this, name);
  };
  // An editor made of ordinary elements is a field too, also as part of the text around it.
  const EDITOR = '[contenteditable]:not([contenteditable="false" i])';
  const inEditor = (node: Node): boolean => {
    const el = (node.nodeType === 1 ? node : node.parentElement) as Element | null;
    return !!el?.closest(EDITOR) || el?.tagName === 'TEXTAREA';
  };
  const HOLDS = `${EDITOR},textarea,input[value]`;
  const realText = descriptor(Node.prototype, 'textContent')!;
  /** The same nodes with their fields masked, where no page script sees them. */
  const maskedCopy = <T extends Node>(node: T): T => {
    const copy = document.implementation.createHTMLDocument('').importNode(node, true);
    const all = Array.from((copy as unknown as Element).querySelectorAll(HOLDS));
    if (copy.nodeType === 1 && (copy as unknown as Element).matches(HOLDS)) all.push(copy as unknown as Element);
    for (const el of all) {
      if (el.tagName === 'INPUT') {
        if (!plain(el as HTMLInputElement) && attribute.call(el, 'value')) el.setAttribute('value', filled);
      } else if ((realText.get!.call(el) as string).trim()) realText.set!.call(el, filled);
    }
    return copy;
  };
  const text = (proto: object, name: string, read: (node: Element, real: string, get: () => unknown) => unknown): void => {
    const d = descriptor(proto, name);
    if (!d?.get) return;
    Object.defineProperty(proto, name, {
      ...d,
      get(this: Element) {
        const real = d.get!.call(this) as string | null;
        if (!real) return real;
        if (inEditor(this)) return real.trim() ? filled : real;
        return (this.nodeType === 1 || this.nodeType === 11) && this.querySelector(HOLDS) || name === 'outerHTML' ? read(this, real, d.get!) : real;
      },
    });
  };
  const copied = (node: Element, _real: string, get: () => unknown): unknown => get.call(maskedCopy(node));
  text(Node.prototype, 'textContent', copied);
  for (const name of ['nodeValue', 'data']) text(name === 'data' ? CharacterData.prototype : Node.prototype, name, (_node, real) => real);
  text(Element.prototype, 'innerHTML', copied);
  text(Element.prototype, 'outerHTML', copied);
  text(ShadowRoot.prototype, 'innerHTML', copied);
  // As it is laid out: a copy is not. An editor stands on lines of its own, or
  // the text comes without its lines.
  for (const name of ['innerText', 'outerText']) {
    text(HTMLElement.prototype, name, (node, real, get) => {
      let shown = `\n${real}\n`;
      for (const el of Array.from(node.querySelectorAll(EDITOR))) {
        const part = (get.call(el) as string).trim();
        if (!part) continue;
        const next = shown.split(`\n${part}\n`).join(`\n${filled}\n`);
        if (next === shown) return realText.get!.call(maskedCopy(node));
        shown = next;
      }
      return shown.slice(1, -1);
    });
  }
}

/** What a filled field reads as. */
export const FILLED = '(filled by the user)';
export const MASKED_WORLD = 'wmux-masked-reads';
const MASK_JS = `(${String(maskFields)})(${JSON.stringify(FILLED)})`;

const worldsOf = new WeakMap<WebContents, FrameWorlds>();

/** The worlds a worker's reads run in on a masked page. */
export function maskedWorldsOf(page: WebContents, send: CdpSend): FrameWorlds {
  let worlds = worldsOf.get(page);
  if (!worlds) worldsOf.set(page, worlds = new FrameWorlds(send, MASKED_WORLD, MASK_JS));
  return worlds;
}

/** In a picture typed text is dots, and what else a field shows is not drawn. */
function hideText(on: boolean): boolean {
  const world = globalThis as unknown as { __wmuxHidden?: { sheet: CSSStyleSheet; roots: Array<Document | ShadowRoot> } };
  const done = world.__wmuxHidden;
  if (done) for (const root of done.roots) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== done.sheet);
  world.__wmuxHidden = undefined;
  if (!on) return true;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync('input:not([type=button i],[type=submit i],[type=reset i],[type=checkbox i],[type=radio i]),textarea{-webkit-text-security:disc!important}'
    + 'select,input:is([type=date i],[type=time i],[type=month i],[type=week i],[type=datetime-local i],[type=color i],[type=range i],[type=file i]),[contenteditable]:not([contenteditable="false" i]),[contenteditable]:not([contenteditable="false" i]) *'
    + '{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important}input:is([type=color i],[type=range i]){opacity:0!important}');
  const roots: Array<Document | ShadowRoot> = [];
  const walk = (root: Document | ShadowRoot): void => {
    roots.push(root);
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    for (const el of Array.from(root.querySelectorAll('*'))) if (el.shadowRoot) walk(el.shadowRoot);
  };
  walk(document);
  world.__wmuxHidden = { sheet, roots };
  return true;
}

export const NO_PICTURE = 'BROWSER_NO_PICTURE: the user worked in this page, and a part of it could not be kept out of a picture. Read it with browser_snapshot instead.';

/** Takes a picture of a page a person had, without what they typed. */
export async function withoutTypedText<T>(page: WebContents, send: CdpSend, take: () => Promise<T>): Promise<T> {
  // The page's own process, and each frame of another site on its own session.
  const sessions: Array<{ send: CdpSend; worlds: FrameWorlds }> = [{ send, worlds: maskedWorldsOf(page, send) }];
  for (const id of frameSessionsOf(page).all()) {
    const there: CdpSend = (method, params) => page.debugger.sendCommand(method, params, id) as Promise<unknown>;
    sessions.push({ send: there, worlds: new FrameWorlds(there, MASKED_WORLD, MASK_JS) });
  }
  const everywhere = async (on: boolean): Promise<boolean> => {
    const answers = await Promise.all(sessions.map(async ({ send: there, worlds }) => {
      const top = ((await there('Page.getFrameTree')) as { frameTree: { frame: { id: string } } }).frameTree.frame.id;
      const frames = [top, ...(await listChildFrames(there)).map((f) => f.frameId)];
      return Promise.all(frames.map((id) => evaluateInFrame(there, worlds, id, `(${String(hideText)})(${on})`, undefined, 1_500)));
    }));
    return answers.flat().every((a) => 'value' in a && a.value === true);
  };
  try {
    if (!(await everywhere(true).catch(() => false))) throw new Error(NO_PICTURE);
    return await take();
  } finally {
    await everywhere(false).catch(() => false);
  }
}
