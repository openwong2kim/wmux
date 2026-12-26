// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sent: Array<[string, Record<string, unknown>]> = [];
vi.mock('../browserScope', () => ({
  sendScopedBrowserRpc: async (method: string, scope: { surfaceId?: string }, params: Record<string, unknown>) => { sent.push([method, { ...params, on: scope.surfaceId }]); return params.key === 'Enter' ? { note: 'no sign' } : {}; },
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
  return { fill: vi.fn(async () => undefined), evaluate: async <R, A>(fn: (n: Element, a: A) => R, a?: A) => fn(node, a as A) };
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
    expect(await (page.keyboard.press('Enter') as Promise<unknown>)).toBe('no sign'); // main's note, for the tool to pass on
    sent.length = 0;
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

  it('tells the mouse of a held modifier and presses no key, of any other key not', async () => {
    const pressed = new Set<string>();
    const page = newPage();
    Object.assign(page, { _connection: { toImpl: (o: unknown) => (o === page ? { keyboard: { _pressedModifiers: pressed } } : undefined) } });
    typeThroughMain(page, { workspaceId: 'ws', surfaceId: 'tab' });
    await page.keyboard.down('Shift');
    await page.keyboard.down('Alt');
    expect([...pressed]).toEqual(['Shift', 'Alt']);
    await page.keyboard.up('Shift');
    expect([...pressed]).toEqual(['Alt']);
    // The gesture closed its own tab: letting go is no failure.
    Object.assign(page, { _connection: { toImpl: () => { throw new Error('gone'); } } });
    await page.keyboard.up('Alt');
    for (const key of ['a', 'Enter', 'ShiftLeft']) await expect(page.keyboard.down(key)).rejects.toThrow('Nothing was done');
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
    for (const html of ['<input type="number">', '<select></select>', '<p>text</p>']) {
      const el = handle(html);
      await expect(fillElement(inApp(), el, '1,200'), html).rejects.toThrow('Nothing was typed');
      expect(el.fill, html).not.toHaveBeenCalled();
    }
    for (const html of ['<input type="date">', '<input type="range">']) {
      const el = handle(html);
      await fillElement(inApp(), el, '2026-12-24');
      expect(el.fill, html).toHaveBeenCalledWith('2026-12-24');
    }
    expect(sent).toEqual([]);
  });

  it('waits for a field that opens later, and says so when it never does', async () => {
    vi.useFakeTimers();
    try {
      const el = handle('<input disabled>');
      const later = fillElement(inApp(), el, 'x');
      await vi.advanceTimersByTimeAsync(300);
      (document.body.firstElementChild as HTMLInputElement).disabled = false;
      await vi.advanceTimersByTimeAsync(100);
      await later;
      expect(sent.map(([, p]) => p.text)).toEqual(['x']);
      const never = expect(fillElement(inApp(), handle('<input readonly>'), 'x')).rejects.toThrow('Nothing was typed');
      await vi.advanceTimersByTimeAsync(11_000);
      await never;
    } finally {
      vi.useRealTimers();
    }
  });

  it('a label stands for its field: typed here, never through fill()', async () => {
    const el = handle('<label>Mail <input></label>');
    await fillElement(inApp(), el, 'x');
    expect([sent.map(([, p]) => p.text), el.fill.mock.calls]).toEqual([['x'], []]);
  });

  it('humanlike: holds the keys, and puts in as text what no key types', async () => {
    await typeHumanlike(inApp(), '', 'a\t😀한', { minDelay: 1, maxDelay: 1 });
    expect(sent.map(([m, p]) => [m.split('.')[1], p.key ?? p.text])).toEqual([['press', 'a'], ['type', '\t'], ['type', '😀'], ['type', '한']]);
    expect(sent[0][1].holdMs).toBeGreaterThan(0);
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
