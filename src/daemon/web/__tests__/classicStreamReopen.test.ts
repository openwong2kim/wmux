/**
 * The /classic viewer opens its pane stream again when a compressed frame cannot
 * be read: going on would leave a hole in the screen.
 *
 * Runs the shipped index.html + app.js verbatim in jsdom, like inputGrantLive.test.ts.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createFrameOrder, PANE_STREAM_COMPRESS_QUERY } from '../../../shared/terminal/paneStreamFrames';

interface JsdomWindow extends Window {
  eval(src: string): unknown;
  close(): void;
}
const { JSDOM } = createRequire(__filename)('jsdom') as {
  JSDOM: new (html: string, opts: Record<string, unknown>) => { window: JsdomWindow };
};

const FRONTEND = join(__dirname, '..', 'frontend');
const noop = (): void => undefined;
const read = (name: string): string => readFileSync(join(FRONTEND, name), 'utf8');
const b64 = (text: string): string => Buffer.from(text).toString('base64');

interface FakeStream { url: string; readyState: number; fire(type: string, data: string): void }

async function load() {
  const html = read('index.html').replace(/<script[\s\S]*?<\/script>/gi, '');
  const dom = new JSDOM(html, { url: 'https://desk.example/classic?token=t0k', runScripts: 'outside-only', pretendToBeVisual: true });
  const win = dom.window as unknown as Record<string, unknown>;
  const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body });
  win['fetch'] = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.startsWith('/api/config')) return json({ allowInput: false });
    if (url.startsWith('/api/sessions')) return json({ sessions: [{ id: 'p1', name: 'pane', cols: 80, rows: 24 }] });
    return json({}, 403);
  });
  const all: FakeStream[] = [];
  win['EventSource'] = class {
    readyState = 1;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private handlers = new Map<string, (e: { data: string }) => void>();
    constructor(public url: string) { all.push(this); }
    addEventListener(type: string, fn: (e: { data: string }) => void) { this.handlers.set(type, fn); }
    fire(type: string, data: string) { this.handlers.get(type)?.({ data }); }
    close() { this.readyState = 2; }
  };
  const written: string[] = [];
  win['Terminal'] = function Terminal() {
    return {
      options: {},
      element: { offsetWidth: 640, offsetHeight: 384 },
      open: noop, focus: noop, reset: noop, resize: noop,
      write: (d: string | Uint8Array) => { written.push(typeof d === 'string' ? d : Buffer.from(d).toString()); },
      hasSelection: () => false, getSelection: () => '',
      attachCustomKeyEventHandler: noop, onSelectionChange: noop, onData: noop,
    };
  };
  win['wmuxTerminalShared'] = { canInflateFrames: () => true, createFrameOrder, PANE_STREAM_COMPRESS_QUERY };
  win['wmuxAttentionFormat'] = {};
  win['wmuxTouchScroll'] = { attachTouchScroll: noop };
  win['wmuxInlineImages'] = { sync: noop };
  win['wmuxWebKeys'] = { decideWebKey: () => null };
  dom.window.eval(read('pairQuery.js'));
  dom.window.eval(read('app.js'));
  const streams = () => all.filter((s) => s.url.startsWith('/api/stream'));
  await expect.poll(() => streams().length, { timeout: 5_000 }).toBe(1);
  streams()[0].fire('meta', JSON.stringify({ cols: 80, rows: 24 }));
  return { dom, streams, written };
}

describe('/classic and a pane-stream frame that does not inflate', () => {
  it('closes the stream, writes nothing after the hole, and opens it again without compression', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(noop);
    const page = await load();
    try {
      const first = page.streams()[0];
      expect(first.url).toContain('z=1');
      first.fire('zdata', b64('not a deflate stream'));
      first.fire('data', b64('after the hole'));
      await expect.poll(() => page.streams().length, { timeout: 5_000 }).toBe(2);
      expect(first.readyState).toBe(2);
      expect(page.written.join('')).not.toContain('after the hole');

      const second = page.streams()[1];
      expect(second.url).not.toContain('z=1');
      second.fire('meta', JSON.stringify({ cols: 80, rows: 24 }));
      second.fire('data', b64('live again'));
      expect(page.written.join('')).toContain('live again');
    } finally {
      page.dom.window.close();
      error.mockRestore();
    }
  });
});
