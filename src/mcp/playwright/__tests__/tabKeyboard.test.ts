// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sent: Array<[string, Record<string, unknown>]> = [];
vi.mock('../browserScope', () => ({
  sendScopedBrowserRpc: async (method: string, scope: { surfaceId?: string }, params: Record<string, unknown>) => { sent.push([method, { ...params, on: scope.surfaceId }]); },
}));

import { typeHumanlike } from '../human-typing';
import { fillElement, typeThroughMain } from '../tabKeyboard';

const own = vi.fn(async () => undefined);
const newPage = () => ({ keyboard: { press: own, insertText: own, type: own, down: own, up: own } }) as never as Parameters<typeof typeThroughMain>[0];
const inApp = () => { const page = newPage(); typeThroughMain(page, { workspaceId: 'ws', surfaceId: 'tab' }); return page; };
const commands: string[] = [];

/** A handle on `html`'s element, as Playwright's: evaluate runs on the node. */
function handle(html: string) {
  document.body.innerHTML = html;
  const node = document.body.firstElementChild as HTMLElement;
  node.scrollIntoView = () => undefined;
  if (node.hasAttribute('contenteditable')) { Object.defineProperty(node, 'isContentEditable', { value: true }); node.tabIndex = 0; }
  return { fill: vi.fn(async () => undefined), evaluate: async <R>(fn: (n: Element) => R) => fn(node) };
}

beforeEach(() => {
  sent.length = 0;
  commands.length = 0;
  own.mockClear();
  document.execCommand = ((name: string) => { commands.push(name); return true; }) as never;
});

describe('typing into an in-app tab', () => {
  it('sends every way of typing to the tab, and nothing over the page\'s own keyboard', async () => {
    const page = inApp();
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.insertText('한글');
    await page.keyboard.type('a\n');
    await typeHumanlike(page, '', 'b', { minDelay: 1, maxDelay: 1 });
    expect(sent.map(([m, p]) => `${m.split('.')[1]} ${String(p.key ?? p.text)} ${String(p.on)}`)).toEqual([
      'press Shift+Enter tab', 'type 한글 tab', 'press a tab', 'press Enter tab', 'press b tab',
    ]);
    expect(own).not.toHaveBeenCalled();
  });

  it('follows the scope of the latest call, and refuses to hold a modifier', async () => {
    const page = inApp();
    typeThroughMain(page, { workspaceId: 'ws', surfaceId: 'later' });
    await page.keyboard.press('a');
    expect(sent[0][1].on).toBe('later');
    sent.length = 0;
    for (const key of ['Shift', 'ControlLeft', 'Meta']) await expect(page.keyboard.down(key)).rejects.toThrow('Nothing was done');
    expect([sent, own.mock.calls]).toEqual([[], []]);
  });

  it('fills a field by selecting its text and typing the value; an empty value clears it', async () => {
    for (const html of ['<input type="email">', '<textarea></textarea>', '<div contenteditable></div>']) {
      sent.length = commands.length = 0;
      const el = handle(html);
      await fillElement(inApp(), el, 'x');
      expect([commands, sent.map(([, p]) => p.text), el.fill.mock.calls], html).toEqual([['selectAll'], ['x'], []]);
    }
    sent.length = commands.length = 0;
    await fillElement(inApp(), handle('<input>'), '');
    expect([commands, sent]).toEqual([['selectAll', 'delete'], []]);
  });

  it('types nothing into a field that cannot take it, and leaves what is not typed to fill()', async () => {
    for (const html of ['<input disabled>', '<input readonly>', '<textarea readonly></textarea>']) {
      await expect(fillElement(inApp(), handle(html), 'x'), html).rejects.toThrow('Nothing was typed');
    }
    for (const html of ['<input type="date">', '<input type="range">', '<select></select>', '<p>text</p>']) {
      const el = handle(html);
      await fillElement(inApp(), el, '2026-12-24');
      expect(el.fill, html).toHaveBeenCalledWith('2026-12-24');
    }
    expect(sent).toEqual([]);
  });

  it('leaves a Chrome tab\'s page alone', async () => {
    const page = newPage();
    const el = handle('<input>');
    await fillElement(page, el, 'x');
    await page.keyboard.press('a');
    expect(el.fill).toHaveBeenCalledWith('x');
    expect(own).toHaveBeenCalledOnce();
    expect(sent).toEqual([]);
  });
});
