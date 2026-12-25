// Text and keys for an in-app tab go to that page itself.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FrameWorlds, type CdpSend } from '../frameAccess';
import { FrameSessions, insertPageText, isPageKey, pressPageKey } from '../pageTyping';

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
    if (method === 'Runtime.evaluate' && String(params!.expression).includes('isContentEditable')) return { result: { value: field ? 'yes' : 'no' } };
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
  return { order, ignore, contents, page: { contents: contents as never, send, worlds: new FrameWorlds(send), frames: new FrameSessions({ on: vi.fn(), sendCommand: vi.fn(async () => ({})) } as never), stopIfHeld: () => undefined }, send };
}

describe('typing into an in-app tab', () => {
  it('names the page for text and for keys, and never sends the debugger\'s own input commands', async () => {
    const p = page();
    await insertPageText(p.page, '한글 a');
    await pressPageKey(p.page, { cdp: {}, keyCode: 'Enter', modifiers: ['shift'], text: '\r' });
    expect(p.order).toEqual(['text 한글 a', 'listen in top', 'keyDown Enter', 'char \r', 'keyUp Enter', 'wait']);
    expect(p.contents.sendInputEvent.mock.calls[0][0]).toMatchObject({ modifiers: ['shift'] });
    expect(p.send.mock.calls.filter(([m]) => String(m).startsWith('Input.'))).toEqual([]);
  });

  it('takes back what waits for a key that was stopped, and gives no key', async () => {
    const p = page();
    p.page.stopIfHeld = () => { throw new Error('taken over'); };
    await expect(pressPageKey(p.page, { cdp: {}, keyCode: 'a', modifiers: ['meta'] })).rejects.toThrow('taken over');
    expect(p.contents.sendInputEvent).not.toHaveBeenCalled();
    const scripts = p.send.mock.calls.filter(([m]) => m === 'Runtime.evaluate').map(([, q]) => String((q as { expression: string }).expression));
    // Run as the page would: what listened for the key is gone, and an ordinary key never sets it off.
    const listeners: Array<[string, (e: object) => void]> = [];
    const world = { wmuxKeyOff: undefined as undefined | (() => void) };
    const execCommand = vi.fn();
    const run = (js: string) => new Function('globalThis', 'addEventListener', 'removeEventListener', 'document', 'setTimeout', js)(world,
      (type: string, fn: (e: object) => void) => listeners.push([type, fn]),
      (type: string, fn: unknown) => { const i = listeners.findIndex(([t, f]) => t === type && f === fn); if (i >= 0) listeners.splice(i, 1); }, { execCommand }, () => 0);
    const [listen, off] = scripts.slice(-2);
    run(listen);
    expect(listeners.length).toBeGreaterThan(0);
    for (const [type, fn] of [...listeners]) if (type === 'keydown') fn({ metaKey: false });
    expect(execCommand).not.toHaveBeenCalled();
    run(off);
    expect(listeners).toEqual([]);
  });

  it('presses no Alt+Enter on a link, which would save it, and any other Enter there', async () => {
    const enter = (modifiers: Array<'alt' | 'meta'>) => ({ cdp: { key: 'Enter' }, keyCode: 'Enter', modifiers });
    const on = (link: boolean) => {
      const p = page();
      const answer = p.send.getMockImplementation() as CdpSend;
      p.send.mockImplementation(async (method: string, params?: Record<string, unknown>) => (String(params?.expression).includes("hasAttribute('href')") ? { result: { value: link } } : answer(method, params)));
      return p;
    };
    const link = on(true);
    await expect(pressPageKey(link.page, enter(['alt']))).rejects.toThrow('would save it as a file');
    expect(link.contents.sendInputEvent).not.toHaveBeenCalled();
    for (const [there, keys] of [[on(true), []], [on(true), ['meta']], [on(false), ['alt']]] as const) {
      await pressPageKey(there.page, enter([...keys]));
      expect(there.order).toContain('keyDown Enter');
    }
  });

  it('a key that types nothing sends no character', async () => {
    const p = page();
    await pressPageKey(p.page, { cdp: {}, keyCode: 'Tab', modifiers: [] });
    expect(p.order).toEqual(['listen in top', 'keyDown Tab', 'keyUp Tab', 'wait']);
  });

  it('a page that was never drawn is asked for a picture before the key, and is not waited for', async () => {
    const p = page(['top'], [], { drawn: false });
    await pressPageKey(p.page, { cdp: {}, keyCode: 'Tab', modifiers: [] });
    expect(p.order).toEqual(['picture', 'listen in top', 'keyDown Tab', 'keyUp Tab', 'wait']);
  });

  it('says when the page gave no sign of a key, and keeps the menu off for a while', async () => {
    vi.useFakeTimers();
    try {
      const p = page(['top'], [], { seen: false });
      expect(await pressPageKey(p.page, { cdp: {}, keyCode: 'Enter', modifiers: [], text: '\r' })).toBe(false);
      expect(p.ignore.at(-1)).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(p.ignore.at(-1)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the menu comes back at once after a key that takes the page elsewhere', async () => {
    const p = page();
    const works = p.send.getMockImplementation() as CdpSend;
    p.send.mockImplementation(async (m: string, a?: Record<string, unknown>) => { if (a?.awaitPromise) throw new Error('Execution context was destroyed.'); return works(m, a); });
    expect(await pressPageKey(p.page, { cdp: {}, keyCode: 'Enter', modifiers: [], text: '\r' })).toBe(true);
    expect(p.ignore).toEqual([true, false]);
  });

  it('the menu comes back only after the last of several presses', async () => {
    const p = page();
    const tab = { cdp: {}, keyCode: 'Tab', modifiers: [] };
    await Promise.all([pressPageKey(p.page, tab, 5), pressPageKey(p.page, tab, 60)]);
    expect(p.ignore).toEqual([true, true, true, false]);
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
    await pressPageKey(p.page, { cdp: {}, keyCode: '0', modifiers: ['control'] });
    expect([marked, isPageKey(p.contents), p.ignore]).toEqual([[true, true], false, [true, false]]);
  });

  it('holds a key as long as asked', async () => {
    vi.useFakeTimers();
    try {
      const p = page();
      const done = pressPageKey(p.page, { cdp: {}, keyCode: 'a', modifiers: [], text: 'a' }, 80);
      await vi.advanceTimersByTimeAsync(79);
      expect(p.order.at(-1)).toBe('char a');
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(p.order).toContain('keyUp a');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the clipboard alone: Cmd+C, X and V on macOS are refused, sending nothing', async () => {
    const was = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      for (const [keyCode, instead] of [['c', 'Read the text'], ['x', 'Read the text'], ['v', 'Type the text']]) {
        const p = page();
        await expect((async () => pressPageKey(p.page, { cdp: {}, keyCode, modifiers: ['meta'] }))()).rejects.toThrow(instead);
        expect(p.order).toEqual([]);
      }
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
        await pressPageKey(p.page, { cdp: {}, keyCode: 'a', modifiers: [...modifiers] });
        expect(p.send.mock.calls.some(([, a]) => String(a?.expression).includes('selectAll')), platform + modifiers.join()).toBe(selects);
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: was });
    }
  });

  it('follows the focus into frames of the same process', async () => {
    const near = page(['top', 'kid', 'grandkid']);
    await pressPageKey(near.page, { cdp: {}, keyCode: 'a', modifiers: [], text: 'a' });
    expect(near.order[0]).toBe('listen in grandkid');
  });

  it('a frame of another process is typed into on its own session, never through the page', async () => {
    const calls: string[] = [];
    // The page: its focused element is a frame it cannot look into. The frame: a field in it has the focus.
    const send = vi.fn(async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      const js = String(params.expression);
      if (method.startsWith('Input.')) calls.push(`${sessionId ?? 'page'} ${method} ${String(params.text ?? params.key)}`);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: sessionId ? 'away' : 'top', loaderId: 'l', url: '' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'DOM.describeNode') return { node: { frameId: 'away' } };
      if (js.includes("'IFRAME'")) return { result: sessionId ? {} : { objectId: 'o' } };
      if (js.includes('isContentEditable')) return { result: { value: 'yes' } };
      return { result: { value: params.awaitPromise ? true : undefined } };
    });
    const contents = { insertText: vi.fn(), sendInputEvent: vi.fn(), setIgnoreMenuShortcuts: vi.fn() };
    const heard: Record<string, (...args: unknown[]) => void> = {};
    const attach = vi.fn(async () => { heard.message({}, 'Target.attachedToTarget', { sessionId: 'S', targetInfo: { targetId: 'away' } }); return {}; });
    const frames = new FrameSessions({ on: (name: string, fn: (...args: unknown[]) => void) => { heard[name] = fn; }, sendCommand: attach } as never);
    const p = { contents: contents as never, send, worlds: new FrameWorlds(send as CdpSend), frames, stopIfHeld: () => undefined };
    await insertPageText(p, '4242');
    expect(calls).toEqual(['S Input.insertText 4242']);
    calls.length = 0;
    expect(await pressPageKey(p, { cdp: { key: 'Tab', code: 'Tab' }, keyCode: 'Tab', modifiers: [] })).toBe(true);
    expect(calls).toEqual(['S Input.dispatchKeyEvent Tab', 'S Input.dispatchKeyEvent Tab']);
    // A key the frame's session did not take is not reported as seen.
    const works = send.getMockImplementation()!;
    send.mockImplementation(async (method, params, sessionId) => {
      if (method === 'Input.dispatchKeyEvent' || params?.awaitPromise) throw new Error('Session with given id not found.');
      return works(method, params, sessionId);
    });
    expect(await pressPageKey(p, { cdp: { key: 'Tab', code: 'Tab' }, keyCode: 'Tab', modifiers: [] })).toBe(false);
    send.mockImplementation(works);
    expect(attach).toHaveBeenCalledOnce();
    // Asked again once the debugger was detached; a frame that went has no session.
    heard.detach();
    await insertPageText(p, 'x');
    expect(attach).toHaveBeenCalledTimes(2);
    heard.message({}, 'Target.detachedFromTarget', { sessionId: 'S' });
    await expect(insertPageText(p, 'x')).rejects.toThrow('BROWSER_FRAME_UNREACHABLE');
    expect([contents.insertText.mock.calls, contents.sendInputEvent.mock.calls]).toEqual([[], []]);
  });

  it('refuses a frame whose own document cannot be read, instead of asking for it for ever', async () => {
    const send = vi.fn(async (method: string, _params?: Record<string, unknown>, _sessionId?: string) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'away', loaderId: 'l', url: '' } } };
      if (method === 'Page.createIsolatedWorld') throw new Error('no world');
      return {};
    });
    const heard: Record<string, (...args: unknown[]) => void> = {};
    const frames = new FrameSessions({ on: (name: string, fn: (...args: unknown[]) => void) => { heard[name] = fn; }, sendCommand: async () => ({}) } as never);
    heard.message({}, 'Target.attachedToTarget', { sessionId: 'S', targetInfo: { targetId: 'away' } });
    await expect(insertPageText({ contents: {} as never, send, worlds: new FrameWorlds(send as CdpSend), frames, stopIfHeld: () => undefined }, 'x')).rejects.toThrow('BROWSER_FRAME_UNREACHABLE');
  });

  it('asks again when the debugger was detached while it was asking', async () => {
    const heard: Record<string, (...args: unknown[]) => void> = {};
    const asks = vi.fn(async () => { if (asks.mock.calls.length === 1) heard.detach(); return {}; });
    const frames = new FrameSessions({ on: (name: string, fn: (...args: unknown[]) => void) => { heard[name] = fn; }, sendCommand: asks } as never);
    await frames.of('away');
    await frames.of('away');
    await frames.of('away');
    expect(asks).toHaveBeenCalledTimes(2);
  });

  it('refuses, sending nothing, where that frame cannot be attached to', async () => {
    const far = page(['top', 'away'], ['away']);
    await expect(insertPageText(far.page, 'x')).rejects.toThrow('BROWSER_FRAME_UNREACHABLE');
    await expect(pressPageKey(far.page, { cdp: {}, keyCode: 'a', modifiers: [], text: 'a' })).rejects.toThrow('Nothing was typed');
    expect(far.order).toEqual([]);
  });

  it('a page that does not answer (its own dialog is open) holds the caller only so long', async () => {
    vi.useFakeTimers();
    try {
      const p = page();
      const quick = p.send.getMockImplementation() as CdpSend;
      p.send.mockImplementation((m: string, a?: Record<string, unknown>) => (a?.awaitPromise ? new Promise(() => undefined) : quick(m, a)));
      let done = false;
      void pressPageKey(p.page, { cdp: {}, keyCode: 'Enter', modifiers: [], text: '\r' }).then(() => { done = true; });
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
    expect(senders.sort()).toEqual(['PhoneBrowserChrome.ts', 'pageTyping.ts']);
  });
});
