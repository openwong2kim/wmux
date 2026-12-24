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
import { FrameWorlds, type CdpSend } from './frameAccess';

/** What is remembered of a tab a person had open; it outlives a page that sleeps. */
export interface PersonMarks {
  /** The person has the page open. */
  shown: boolean;
  /** The document there now is one they had, or one a form of theirs led to. */
  now: boolean;
  /** What comes next was asked for with a form, or while the person had the
   *  page: a site often answers with the same fields, filled in. */
  carry: boolean;
  /** Where they were in it. Going back brings what they typed back too. */
  visited: Set<string>;
}

const marks = new WeakMap<WebContents, PersonMarks>();

/** Whether a page's own next step may show the same fields again: a form does,
 *  and so do a script, a refresh or a reload that stay on the site. A link
 *  someone follows, or an address someone opens, ends it. */
function leadsOn(reason: string, to: string, from: string): boolean {
  if (reason.startsWith('formSubmission')) return true;
  if (!/^(?:scriptInitiated|metaTagRefresh|httpHeaderRefresh|reload)$/.test(reason)) return false;
  try {
    return new URL(to).origin === new URL(from).origin;
  } catch {
    return true;
  }
}

/** The tabs a person had open whose page is not there now, by surface. */
export const sleepingMarks = new Map<string, PersonMarks>();

/** Whether a tab without a page is at an address the person had open. */
export function sleepsMasked(surfaceId: string, url: string): boolean {
  return sleepingMarks.get(surfaceId)?.visited.has(addressWithoutQuery(url)) === true;
}

/** Goes on with what is remembered of the tab this page is for. */
export function keepMarks(page: WebContents, m: PersonMarks): void {
  marks.set(page, m);
  let top: string | undefined;
  const topFrame = async (): Promise<void> => {
    top ??= ((await page.debugger.sendCommand('Page.getFrameTree')) as { frameTree: { frame: { id: string } } }).frameTree.frame.id;
  };
  let followed = false;
  page.debugger.on('message', (_event, method: string, params: { frameId?: string; reason?: string; url?: string }) => {
    // Not known which frame yet: taken for the page itself.
    if (method !== 'Page.frameRequestedNavigation' || (top !== undefined && params.frameId !== top)) return;
    followed = params.reason === 'anchorClick';
    m.carry = m.now && leadsOn(params.reason ?? '', params.url ?? '', page.mainFrame.url);
  });
  page.on('did-start-navigation', (details) => {
    void topFrame().catch(() => undefined);
    if (!details.isMainFrame || details.isSameDocument) return;
    if (m.shown && !followed) m.carry = true;
    followed = false;
  });
  page.on('did-navigate', (_event, url) => {
    m.now = m.shown || m.carry || m.visited.has(addressWithoutQuery(url));
    m.carry = false;
    if (m.now) m.visited.add(addressWithoutQuery(url));
  });
  // The same document under another address: what is typed in it stays.
  page.on('did-navigate-in-page', (_event, url, isMainFrame) => { if (isMainFrame && m.now) m.visited.add(addressWithoutQuery(url)); });
}

export function marksOf(page: WebContents): PersonMarks | undefined {
  return marks.get(page);
}

/** Call when a person opens a bot's page, before it shows. */
export function personOpens(page: WebContents): void {
  let m = marks.get(page);
  if (!m) keepMarks(page, m = { shown: true, now: true, carry: false, visited: new Set() });
  m.shown = m.now = true;
  m.visited.add(addressWithoutQuery(page.mainFrame.url));
}

/** Call before a person types or taps in a bot's page without opening it (from
 *  their phone). */
export function personActs(page: WebContents): void {
  const shown = marks.get(page)?.shown === true;
  personOpens(page);
  if (!shown) personLeaves(page);
}

/** Call when they give it back. What they typed stays masked. */
export function personLeaves(page: WebContents): void {
  const m = marks.get(page);
  if (m) m.shown = false;
}

export function readsMasked(page: WebContents | undefined | null): boolean {
  return !!page && marks.get(page)?.now === true;
}

/** `answer` without the query of a masked page's address: a form may have put
 *  what was typed there. */
export function withoutTypedAddress<T>(answer: T, pages: readonly WebContents[]): T {
  let json: string | undefined;
  for (const page of pages) {
    if (page.isDestroyed() || !readsMasked(page)) continue;
    const url = page.getURL();
    const told = addressWithoutQuery(url);
    if (told === url) continue;
    json ??= JSON.stringify(answer);
    json = json?.split(JSON.stringify(url).slice(1, -1)).join(JSON.stringify(told).slice(1, -1));
  }
  return json === undefined ? answer : JSON.parse(json) as T;
}

/** Whether a selector may tell what a field holds by whether it matches: all but
 *  the parts known not to. Self-contained (it is sent as source text). */
export function asksWhatIsTyped(selector: string): boolean {
  // Comments go, escapes become what they stand for, strings become empty.
  let plain = '';
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (c === '/' && selector[i + 1] === '*') {
      const end = selector.indexOf('*/', i + 2);
      i = end < 0 ? selector.length : end + 1;
    } else if (c === '"' || c === "'") {
      for (i++; i < selector.length && selector[i] !== c; i++) if (selector[i] === '\\') i++;
      plain += '""';
    } else if (c === '\\') {
      const hex = /^[0-9a-f]{1,6}/i.exec(selector.slice(i + 1))?.[0];
      const code = hex ? parseInt(hex, 16) : 0;
      const meant = hex ? (code <= 0x10ffff ? String.fromCodePoint(code) : '_') : selector[i + 1] ?? '';
      i += hex ? hex.length + (/\s/.test(selector[i + 1 + hex.length] ?? '') ? 1 : 0) : 1;
      // A name goes on with it, whatever it is: `#a\:checked` is an id.
      plain += /[\w-]/.test(meant) ? meant : '_';
    } else plain += c;
  }
  const PSEUDO = /^(?:not|is|where|has|root|host|scope|hover|focus(?:-within|-visible)?|enabled|disabled|empty|modal|popover-open|link|any-link|defined|(?:first|last|only)-(?:child|of-type)|nth-(?:last-)?(?:child|of-type))$/i;
  const ATTRIBUTE = /^(?:data-(?:wmux-[\w-]+|test[\w-]*|cy|qa[\w-]*)|aria-(?!value)[\w-]+|role|id|class|name|type|for|href|src|alt|title|lang|dir|rel|target|action|method|tabindex|onclick|inert|has-submenu|placeholder|hidden|disabled|required|readonly|contenteditable|autocomplete)$/i;
  for (const [, name] of plain.matchAll(/:+\s*([\w-]*)/g)) if (!PSEUDO.test(name)) return true;
  for (const [, name] of plain.matchAll(/\[\s*(?:[\w*-]*\|(?!=))?\s*([^\s\]=~|^$*]*)/g)) if (!ATTRIBUTE.test(name)) return true;
  return false;
}

/** Runs once in the masked world of each document, before anything else does. */
export function maskFields(filled: string, asks: (selector: string) => boolean): void {
  const world = globalThis as unknown as { __wmuxMasked?: true };
  if (world.__wmuxMasked) return;
  world.__wmuxMasked = true;
  const SAYS_NOTHING = ['button', 'submit', 'reset', 'image', 'checkbox', 'radio'];
  // As the page's own document has them, before any of this.
  const all = Element.prototype.querySelectorAll;
  const allOf = (node: Node, selector: string): Element[] => Array.from((node.nodeType === 9 ? Document.prototype.querySelectorAll : node.nodeType === 11 ? DocumentFragment.prototype.querySelectorAll : all).call(node, selector));
  const { closest, matches } = Element.prototype;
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
  // A list as the page made it is still to be chosen from.
  const isSelected = descriptor(HTMLOptionElement.prototype, 'selected')!.get!;
  const untouched = (el: HTMLSelectElement): boolean => {
    const options = Array.from(el.options);
    const preset = options.some((o) => o.defaultSelected);
    const first = el.multiple || el.size > 1 ? undefined : options.find((o) => !o.disabled) ?? options[0];
    return options.every((o) => isSelected.call(o) === (preset ? o.defaultSelected : o === first));
  };
  const chosen = descriptor(HTMLSelectElement.prototype, 'value')!;
  Object.defineProperty(HTMLSelectElement.prototype, 'value', {
    ...chosen,
    get(this: HTMLSelectElement) {
      const real = chosen.get!.call(this) as string;
      return own.get(this) === real ? real : untouched(this) ? '' : mask(real);
    },
    set(this: HTMLSelectElement, next: string) {
      chosen.set!.call(this, next);
      own.set(this, chosen.get!.call(this) as string);
    },
  });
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
    return node.ownerDocument?.designMode === 'on' || (!!el && !!closest.call(el, EDITOR)) || el?.tagName === 'TEXTAREA';
  };
  const HOLDS = `${EDITOR},textarea,input[value]`;
  const realText = descriptor(Node.prototype, 'textContent')!;
  /** The same nodes with their fields masked, where no page script sees them. */
  const maskedCopy = <T extends Node>(node: T): T => {
    const copy = document.implementation.createHTMLDocument('').importNode(node, true);
    const holders = allOf(copy, HOLDS);
    if (copy.nodeType === 1 && matches.call(copy as unknown as Element, HOLDS)) holders.push(copy as unknown as Element);
    for (const el of holders) {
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
        return (this.nodeType === 1 || this.nodeType === 11) && allOf(this, HOLDS).length > 0 || name === 'outerHTML' ? read(this, real, d.get!) : real;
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
      for (const el of allOf(node, EDITOR)) {
        const part = (get.call(el) as string).trim();
        if (!part) continue;
        // Only a block surely stands on lines of its own.
        if (!/^(?:block|flex|grid|flow-root|list-item)$/.test(getComputedStyle(el).display)) return realText.get!.call(maskedCopy(node));
        const next = shown.split(`\n${part}\n`).join(`\n${filled}\n`);
        if (next === shown) return realText.get!.call(maskedCopy(node));
        shown = next;
      }
      return shown.slice(1, -1);
    });
  }
  // Whether a selector matches would tell too.
  const protos: Array<[object, string[]]> = [[Element.prototype, ['querySelector', 'querySelectorAll', 'matches', 'closest']],
    [Document.prototype, ['querySelector', 'querySelectorAll']], [DocumentFragment.prototype, ['querySelector', 'querySelectorAll']]];
  for (const [proto, names] of protos) {
    for (const name of names) {
      const real = (proto as Record<string, (selector: string) => unknown>)[name];
      (proto as Record<string, unknown>)[name] = function (this: unknown, selector: string) {
        if (asks(String(selector))) throw new Error('BROWSER_FIELD_MASKED: the user had this page open, so a selector cannot ask what a field holds.');
        return real.call(this, selector);
      };
    }
  }
}

/** What a filled field reads as. */
export const FILLED = '(filled by the user)';
export const MASKED_WORLD = 'wmux-masked-reads';
const MASK_JS = `(${String(maskFields)})(${JSON.stringify(FILLED)}, ${String(asksWhatIsTyped)})`;

const worldsOf = new WeakMap<WebContents, FrameWorlds>();

/** The worlds a worker's reads run in on a masked page. */
export function maskedWorldsOf(page: WebContents, send: CdpSend): FrameWorlds {
  let worlds = worldsOf.get(page);
  if (!worlds) worldsOf.set(page, worlds = new FrameWorlds(send, MASKED_WORLD, MASK_JS));
  return worlds;
}

export const NO_PICTURE = 'BROWSER_NO_PICTURE: the user had this page open, so no picture is taken of it. Read it with browser_snapshot; pictures work again on the next page.';
