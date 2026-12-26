// A click or drag with keys held in an in-app tab that has a page: the mouse
// events say which keys are held, and no key is pressed, since that would go
// through the app's window. Through Playwright's own insides (tabKeyboard.ts,
// toldModifiers), so an update that moves them fails here.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { MODES, harnessFor } from '../../../test-utils/realBrowserHarness';

const current = vi.hoisted(() => ({ page: null as unknown }));
vi.mock('../../wmux-client', () => ({ sendRpc: async () => ({ token: null }) }));
vi.mock('../PlaywrightEngine', () => ({
  PlaywrightEngine: { getInstance: () => ({ getPageForScope: async () => current.page, resolveWorkspaceBackend: async () => 'builtin' }) },
}));

import { generateSnapshot } from '../snapshot';
import { typeThroughMain } from '../tabKeyboard';
import { registerInteractionTools } from '../tools/interaction';
import { refFor } from './egoCorpus/_support';

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text?: string }[]; isError?: boolean }>;
const tools = new Map<string, Handler>();
registerInteractionTools(
  { tool: (name: string, _d: string, _s: unknown, handler: Handler) => tools.set(name, handler) } as never,
  { resolveWorkspaceId: async () => 'ws-test' } as never,
);

// The listeners are on window, in the capture phase and there first: they see
// whatever reaches the page at all.
const PAGE = '<!doctype html><script>window.log = []; for (const type of ["mousedown", "mousemove", "mouseup", "click", "keydown", "keyup"])'
  + ' addEventListener(type, (e) => { if (type === "mousemove" && !e.buttons) return;'
  + ' log.push([type, e.target.id || e.target.localName, ...["shift", "alt", "meta", "ctrl"].filter((k) => e[k + "Key"])].join(" ")); }, true);</script>'
  + '<button id="one" style="position:absolute;left:20px;top:20px;width:120px;height:40px">First</button>'
  + '<button id="two" style="position:absolute;left:20px;top:300px;width:120px;height:40px">Second</button>'
  + '<p style="position:absolute;margin:0;left:20px;top:100px;width:220px;font:16px/20px monospace">Some words before <a id="link" href="#to">a link in two lines</a> and after it.</p>'
  + '<div id="card" role="button" tabindex="0" aria-label="Card" style="position:absolute;left:20px;top:200px;width:120px;height:40px"></div>'
  + '<script>card.attachShadow({ mode: "open" }).innerHTML = "<a href=#card style=display:block;height:40px>x</a>"</script>';

function serve(_req: IncomingMessage, res: ServerResponse): void {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(PAGE);
}

for (const mode of MODES) {
  const h = harnessFor(mode, { suiteName: 'heldKeys', serve });

  describe(`keys held in an in-app tab with a page (${mode.name})`, { timeout: 60_000 }, () => {
    it('go with every mouse event, and with nothing else', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const page = (await h.browser().newPage()) as Page;
      await page.goto(h.origin());
      typeThroughMain(page, { workspaceId: 'ws-test', surfaceId: 'tab' });
      current.page = page;
      const snapshot = await generateSnapshot(page);
      const [one, two, link, card] = ['First', 'Second', 'a link in two lines', 'Card'].map((name) => refFor(snapshot, name));
      const act = async (tool: string, args: Record<string, unknown>) => {
        await page.evaluate(() => { (window as unknown as { log: string[] }).log.length = 0; });
        const result = await (tools.get(tool) as Handler)(args);
        return { text: result.content[0].text ?? '', isError: result.isError, log: await page.evaluate(() => (window as unknown as { log: string[] }).log) };
      };

      expect((await act('browser_click', { ref: one, modifiers: ['Shift', 'Alt'] })).log).toEqual(['mousedown one shift alt', 'mouseup one shift alt', 'click one shift alt']);
      expect((await act('browser_click', { x: 60, y: 320, modifiers: ['Meta'] })).log).toEqual(['mousedown two meta', 'mouseup two meta', 'click two meta']);
      // Its box's middle is no part of a link that breaks over two lines.
      expect((await act('browser_click', { ref: link, modifiers: ['Shift'] })).log).toEqual(['mousedown link shift', 'mouseup link shift', 'click link shift']);

      for (const args of [{ sourceRef: one, targetRef: two }, { path: Array.from({ length: 8 }, (_, i) => ({ x: 60 + (i % 2) * 20, y: 40 + i * 40 })) }]) {
        const { log, isError } = await act('browser_drag', { ...args, modifiers: ['Shift'] });
        expect(isError).toBeUndefined();
        expect(log[0]).toBe('mousedown one shift');
        expect(log.filter((l) => l.startsWith('mousemove')).length).toBeGreaterThan(5);
        expect(log.filter((l) => !l.endsWith(' shift') || l.startsWith('key'))).toEqual([]);
      }

      // Alt on a link, also one in a web component or dragged along: not followed, so not saved.
      const inLink = await page.evaluate(() => { const r = document.getElementById('link')!.getClientRects()[0]; return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
      await page.evaluate(() => { location.hash = ''; });
      for (const at of [{ ref: link }, inLink, { ref: card }]) {
        const { text, isError, log } = await act('browser_click', { ...at, modifiers: ['Alt'] });
        expect([isError, log.at(-1)?.startsWith('click'), log.at(-1)?.endsWith(' alt')]).toEqual([true, true, true]);
        expect(text).toContain('would save it as a file');
      }
      expect((await act('browser_click', { ref: one, modifiers: ['Alt'] })).isError).toBeUndefined();
      expect(await page.evaluate(() => [location.hash, '__wmuxAlt' in window])).toEqual(['', false]);

      // Nothing stays held.
      expect((await act('browser_click', { ref: one })).log).toEqual(['mousedown one', 'mouseup one', 'click one']);
      await page.close();
    });
  });
}
