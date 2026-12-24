// Text and keys for an in-app tab go to that page itself.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FrameWorlds, type CdpSend } from '../frameAccess';
import { insertPageText, isPageKey, pressPageKey } from '../pageTyping';

/** A page whose focus sits in `path`: frame ids from the top down. */
function page(focus: string[] = ['top'], otherProcess: string[] = [], { drawn = true, seen = true, field = true } = {}) {
  const order: string[] = [];
  const at = new Map<number, string>();
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'Page.getFrameTree') {
      const node = (i: number): unknown => ({ frame: { id: focus[i], loaderId: 'l', url: '' }, ...(i + 1 < focus.length ? { childFrames: [node(i + 1)] } : {}) });
      return { frameTree: node(0) };
    }
    if (method === 'Page.createIsolatedWorld') {
      if (otherProcess.includes(params!.frameId as string)) throw new Error('No frame for given id found');
      at.set(at.size + 1, params!.frameId as string);
      return { executionContextId: at.size };
    }
    if (method === 'DOM.describeNode') return { node: { frameId: focus[focus.indexOf(params!.objectId as string) + 1] } };
    if (method === 'Runtime.evaluate' && String(params!.expression).includes('isContentEditable')) return { result: { value: field } };
    if (method === 'Runtime.evaluate' && String(params!.expression).includes('activeElement')) {
      const id = at.get(params!.contextId as number)!;
      return { result: focus.indexOf(id) + 1 < focus.length ? { objectId: id } : { subtype: 'null' } };
    }
    if (method === 'Page.captureScreenshot') { order.push('picture'); return new Promise(() => undefined); }
    if (method !== 'Runtime.evaluate') return {};
    if (String(params!.expression).includes("'paint'")) return { result: { value: !drawn } };
    order.push(params!.awaitPromise ? 'wait' : `listen in ${at.get(params!.contextId as number)}`);
    return params!.awaitPromise ? { result: { value: seen } } : {};
  }) as unknown as CdpSend & ReturnType<typeof vi.fn>;
  const contents = {
    insertText: vi.fn(async (text: string) => { order.push(`text ${text}`); }),
    sendInputEvent: vi.fn((e: { type: string; keyCode: string }) => { order.push(`${e.type} ${e.keyCode}`); }),
  };
  const ignore: boolean[] = [];
  Object.assign(contents, { setIgnoreMenuShortcuts: (on: boolean) => { ignore.push(on); } });
  return { order, ignore, contents, page: { contents: contents as never, send, worlds: new FrameWorlds(send) }, send };
}

describe('typing into an in-app tab', () => {
  it('names the page for text and for keys, and never sends the debugger\'s own input commands', async () => {
    const p = page();
    await insertPageText(p.page, '한글 a');
    await pressPageKey(p.page, { keyCode: 'Enter', modifiers: ['shift'], text: '\r' });
    expect(p.order).toEqual(['text 한글 a', 'listen in top', 'keyDown Enter', 'char \r', 'keyUp Enter', 'wait']);
    expect(p.contents.sendInputEvent.mock.calls[0][0]).toMatchObject({ modifiers: ['shift'] });
    expect(p.send.mock.calls.filter(([m]) => String(m).startsWith('Input.'))).toEqual([]);
  });

  it('a key that types nothing sends no character', async () => {
    const p = page();
    await pressPageKey(p.page, { keyCode: 'Tab', modifiers: [] });
    expect(p.order).toEqual(['listen in top', 'keyDown Tab', 'keyUp Tab', 'wait']);
  });

  it('a page that was never drawn is asked for a picture before the key, and is not waited for', async () => {
    const p = page(['top'], [], { drawn: false });
    await pressPageKey(p.page, { keyCode: 'Tab', modifiers: [] });
    expect(p.order).toEqual(['picture', 'listen in top', 'keyDown Tab', 'keyUp Tab', 'wait']);
  });

  it('a key the page gave no sign of is an error, not a success', async () => {
    const p = page(['top'], [], { seen: false });
    await expect(pressPageKey(p.page, { keyCode: 'Tab', modifiers: [] })).rejects.toThrow('BROWSER_KEY_NOT_SEEN');
  });

  it('text is refused, not sent, where no field has the focus', async () => {
    const p = page(['top'], [], { field: false });
    await expect(insertPageText(p.page, 'x')).rejects.toThrow('BROWSER_NOTHING_FOCUSED');
    expect(p.order).toEqual([]);
  });

  it('a world Chrome no longer knows is made again', async () => {
    const p = page();
    const quick = p.send.getMockImplementation() as CdpSend;
    let dead = true;
    p.send.mockImplementation(async (m: string, a?: Record<string, unknown>) => {
      if (dead && m === 'Runtime.evaluate') { dead = false; throw new Error('Cannot find context with specified id'); }
      return quick(m, a);
    });
    await insertPageText(p.page, 'x');
    expect(p.order).toEqual(['text x']);
  });

  it('marks its own keys while it gives them, and keeps them from the app\'s menu', async () => {
    const p = page();
    const marked: boolean[] = [];
    p.contents.sendInputEvent.mockImplementation(() => { marked.push(isPageKey(p.contents)); });
    await pressPageKey(p.page, { keyCode: '0', modifiers: ['control'] });
    expect([marked, isPageKey(p.contents), p.ignore]).toEqual([[true, true], false, [true, false]]);
  });

  it('holds a key as long as asked', async () => {
    vi.useFakeTimers();
    try {
      const p = page();
      const done = pressPageKey(p.page, { keyCode: 'a', modifiers: [], text: 'a' }, 80);
      await vi.advanceTimersByTimeAsync(79);
      expect(p.order.at(-1)).toBe('char a');
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(p.order).toContain('keyUp a');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses Cmd+V on macOS, sending nothing', async () => {
    const was = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      const p = page();
      await expect(pressPageKey(p.page, { keyCode: 'v', modifiers: ['meta'] })).rejects.toThrow('Nothing was pressed');
      expect(p.order).toEqual([]);
    } finally {
      Object.defineProperty(process, 'platform', { value: was });
    }
  });

  it('Cmd+A selects the page\'s text on macOS only, where the key alone does not', async () => {
    const was = process.platform;
    try {
      for (const [platform, modifiers, selects] of [['darwin', ['meta'], true], ['darwin', ['control'], false], ['win32', ['meta'], false]] as const) {
        Object.defineProperty(process, 'platform', { value: platform });
        const p = page();
        await pressPageKey(p.page, { keyCode: 'a', modifiers: [...modifiers] });
        expect(p.send.mock.calls.some(([, a]) => String(a?.expression).includes('selectAll')), platform + modifiers.join()).toBe(selects);
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: was });
    }
  });

  it('follows the focus into frames, and refuses, sending nothing, where one has another process', async () => {
    const near = page(['top', 'kid', 'grandkid']);
    await pressPageKey(near.page, { keyCode: 'a', modifiers: [], text: 'a' });
    expect(near.order[0]).toBe('listen in grandkid');
    for (const path of [['top', 'away'], ['top', 'kid', 'away']]) {
      const far = page(path, ['away']);
      await expect(insertPageText(far.page, 'x')).rejects.toThrow('BROWSER_FRAME_UNREACHABLE');
      await expect(pressPageKey(far.page, { keyCode: 'a', modifiers: [], text: 'a' })).rejects.toThrow('Nothing was typed');
      expect(far.order).toEqual([]);
    }
  });

  it('a page that does not answer (its own dialog is open) holds the caller only so long', async () => {
    vi.useFakeTimers();
    try {
      const p = page();
      const quick = p.send.getMockImplementation() as CdpSend;
      p.send.mockImplementation((m: string, a?: Record<string, unknown>) => (a?.awaitPromise ? new Promise(() => undefined) : quick(m, a)));
      let done = false;
      void pressPageKey(p.page, { keyCode: 'Enter', modifiers: [], text: '\r' }).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(1_600);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is the only way main types into a tab (the phone\'s Chrome driver has a browser of its own)', () => {
    const root = path.resolve(__dirname, '../..');
    const senders = (fs.readdirSync(root, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts') && !f.includes('__tests__'))
      .filter((f) => /['"`]Input\.(?:insertText|dispatchKeyEvent|imeSetComposition)['"`]/.test(fs.readFileSync(path.join(root, f), 'utf8')))
      .map((f) => path.basename(f));
    expect(senders).toEqual(['PhoneBrowserChrome.ts']);
  });
});
