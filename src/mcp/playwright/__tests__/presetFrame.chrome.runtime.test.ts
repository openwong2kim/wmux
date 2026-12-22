// A device preset whose pixel ratio is not the display's gives a cross-site
// iframe the wrong size on recent Chrome. Through the real tool handlers, on a
// forced 2x display: an action lands on its target, or fails at once and says
// why. A Chrome that sizes the frame right passes too.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Browser, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { MODES, harnessFor } from '../../../test-utils/realBrowserHarness';

const current = vi.hoisted(() => ({ page: null as unknown }));
vi.mock('../../wmux-client', () => ({ sendRpc: async () => ({ token: null }) }));
vi.mock('../PlaywrightEngine', () => ({
  PlaywrightEngine: {
    getInstance: () => ({
      getPageForScope: async () => current.page,
      resolveWorkspaceBackend: async () => 'chrome',
    }),
  },
}));

import { generateSnapshot } from '../snapshot';
import { registerInspectionTools } from '../tools/inspection';
import { registerInteractionTools } from '../tools/interaction';
import { registerStateTools } from '../tools/state';
import { refFor } from './egoCorpus/_support';

type Handler = (args: Record<string, unknown>) => Promise<{
  content: { type: string; text?: string }[];
  isError?: boolean;
}>;
const tools = new Map<string, Handler>();
const server = { tool: (name: string, _d: string, _s: unknown, handler: Handler) => tools.set(name, handler) };
for (const register of [registerInteractionTools, registerInspectionTools, registerStateTools]) {
  register(server as never, { resolveWorkspaceId: async () => 'ws-test' } as never);
}
async function call(name: string, args: Record<string, unknown>) {
  const handler = tools.get(name);
  if (!handler) throw new Error(`no tool ${name}`);
  const result = await handler(args);
  return { isError: result.isError === true, text: result.content.map((part) => part.text ?? '').join('\n') };
}

/** `/?gap=N&inner=M&tail=T`: a 300 px high cross-site iframe N px down, its nine buttons M px down in it, `Last` T px after them. */
function serve(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const port = (req.headers.host ?? '').split(':').pop();
  const query = (name: string) => Number(url.searchParams.get(name));
  // Every press is logged where it lands, on the page and in the frame.
  const log =
    '<script>window.presses = [];' +
    "addEventListener('click', (e) => presses.push(e.target.id));" +
    "addEventListener('pointerdown', (e) => presses.push('down ' + e.target.id));</script>";
  const buttons = Array.from({ length: 9 }, (_, i) =>
    `<button id="b${i}" aria-label="${i === 4 ? 'Target' : `Other ${i}`}" style="width:120px;height:36px;margin:2px"></button>` +
      (i % 3 === 2 ? '<br>' : ''));
  res.setHeader('content-type', 'text/html');
  res.end(
    '<!doctype html><meta name="viewport" content="width=device-width">' + log +
      (url.pathname === '/frame'
        ? `<style>html{scroll-behavior:smooth}</style><button id="card" aria-label="Card" style="display:${query('card') ? 'block' : 'none'};width:200px;height:${query('card')}px"></button><div style="height:${query('inner')}px"></div>${buttons.join('')}` +
          `<div style="height:${query('tail')}px"></div><button id="last" aria-label="Last" style="width:120px;height:36px"></button><div style="height:${query('room')}px"></div>`
        : '<button id="outer" aria-label="Outer" style="display:block;width:120px;height:36px"></button>' +
          `<div style="height:${query('gap')}px"></div>` +
          `<iframe src="http://localhost:${port}/frame?inner=${query('inner')}&tail=${query('tail')}&room=${query('room')}&card=${query('card')}" style="width:500px;height:300px;border:0"></iframe>` +
          '<div style="height:900px"></div>'),
  );
}

for (const mode of MODES) {
  const h = harnessFor(mode, { suiteName: 'presetFrame', serve, args: ['--force-device-scale-factor=2'] });

  const withPreset = async (
    device: string,
    place: { gap: number; inner: number; tail?: number; room?: number; card?: number },
    run: (act: (tool: string, args?: Record<string, unknown>) => ReturnType<typeof call>, presses: () => Promise<string[]>) => Promise<void>,
  ): Promise<void> => {
    const context = await (h.browser() as unknown as Browser).newContext({ viewport: null });
    try {
      const page: Page = await context.newPage();
      page.setDefaultTimeout(5_000);
      await page.goto(`${h.origin()}?gap=${place.gap}&inner=${place.inner}&tail=${place.tail ?? 0}&room=${place.room ?? 0}&card=${place.card ?? 0}`);
      current.page = page;
      expect((await call('browser_emulate', { device })).isError).toBe(false);
      await page.frames()[1].waitForSelector('#b4', { state: 'attached' });
      const snapshot = await generateSnapshot(page);
      const read = (where: Pick<Page, 'evaluate'>) =>
        where.evaluate(() => (window as unknown as { presses: string[] }).presses);
      await run(
        (tool, args) => call(tool, args ?? { ref: refFor(snapshot, 'Target') }),
        async () => [...(await read(page)).map((press) => `page ${press}`), ...(await read(page.frames()[1] as unknown as Page))],
      );
    } finally {
      await context.close();
    }
  };

  describe(`device preset and a cross-site iframe (${mode.name})`, { timeout: 60_000 }, () => {
    for (const device of ['iPhone 13', 'Pixel 7']) {
      it(`${device}: a click and a drag start on the target`, async (ctx) => {
        if (h.skipUnless(ctx)) return;
        for (const place of [{ gap: 0, inner: 0 }, { gap: 0, inner: 330 }, { gap: 1_700, inner: 0 }]) {
          await withPreset(device, place, async (act, presses) => {
            expect(await act('browser_click')).toMatchObject({ isError: false });
            expect((await presses()).filter((press) => !press.startsWith('down'))).toEqual(['b4']);
          });
        }
        await withPreset(device, { gap: 1_700, inner: 0 }, async (act, presses) => {
          expect(await act('browser_scroll_into_view')).toMatchObject({ isError: false });
          const snapshot = await generateSnapshot(current.page as Page);
          await act('browser_drag', { sourceRef: refFor(snapshot, 'Target'), targetRef: refFor(snapshot, 'Other 8') });
          expect((await presses()).find((press) => press.includes('down'))).toBe('down b4');
        });
      });
    }

    it('Desktop Chrome: a target the iframe cannot scroll to fails at once with the cause', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      for (const tool of ['browser_click', 'browser_hover', 'browser_scroll_into_view', 'browser_screenshot']) {
        await withPreset('Desktop Chrome', { gap: 0, inner: 330 }, async (act, presses) => {
          const wrongSize = (await (current.page as Page).frames()[1].evaluate(() => innerWidth)) !== 500;
          const started = Date.now();
          const result = await act(tool);
          if (!wrongSize) {
            expect(result.isError).toBe(false);
            return;
          }
          expect(result.isError).toBe(true);
          expect(result.text).toContain('emulated pixel ratio');
          expect(result.text).toContain('browser_emulate device:null');
          expect(Date.now() - started).toBeLessThan(3_000);
          expect(await presses()).toEqual([]);
        });
      }
    });

    it('Desktop Chrome: reaches a target by scrolling the frame, or says why not', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      // Room to scroll: the click lands.
      await withPreset('Desktop Chrome', { gap: 0, inner: 330, tail: 2_000, room: 800 }, async (act, presses) => {
        expect(await act('browser_click')).toMatchObject({ isError: false });
        expect((await presses()).filter((press) => !press.startsWith('down'))).toEqual(['b4']);
      });
      // Both ends of a drag never show together: nothing is pressed.
      await withPreset('Desktop Chrome', { gap: 0, inner: 0, tail: 2_000, room: 800 }, async (_act, presses) => {
        const wrongSize = (await (current.page as Page).frames()[1].evaluate(() => innerWidth)) !== 500;
        const snapshot = await generateSnapshot(current.page as Page);
        if (!wrongSize) return;
        const drag = await call('browser_drag', { sourceRef: refFor(snapshot, 'Target'), targetRef: refFor(snapshot, 'Last') });
        expect(drag.text).toContain('do not show at the same time');
        expect(await presses()).toEqual([]);
      });
      // Both fit once the frame has scrolled a little.
      await withPreset('Desktop Chrome', { gap: 0, inner: 110, tail: 100, room: 800 }, async (_act, presses) => {
        const snapshot = await generateSnapshot(current.page as Page);
        const drag = await call('browser_drag', { sourceRef: refFor(snapshot, 'Target'), targetRef: refFor(snapshot, 'Last') });
        expect(drag.isError).toBe(false);
        expect((await presses()).filter((press) => press.includes('down'))).toEqual(['down b4']);
      });
      // From the page into the frame: the page must not scroll its end away.
      await withPreset('Desktop Chrome', { gap: 200, inner: 330, tail: 2_000 }, async (act, presses) => {
        const snapshot = await generateSnapshot(current.page as Page);
        const drag = await act('browser_drag', { sourceRef: refFor(snapshot, 'Outer'), targetRef: refFor(snapshot, 'Target') });
        expect(drag.isError).toBe(false);
        expect((await presses()).filter((press) => press.includes('down'))).toEqual(['page down outer']);
      });
      // Taller than the frame: its middle shows, and that is where a click goes.
      await withPreset('Desktop Chrome', { gap: 0, inner: 0, card: 450 }, async (_act, presses) => {
        const wrongSize = (await (current.page as Page).frames()[1].evaluate(() => innerWidth)) !== 500;
        const ref = refFor(await generateSnapshot(current.page as Page), 'Card');
        const started = Date.now();
        expect((await call('browser_click', { ref })).isError).toBe(false);
        expect(Date.now() - started).toBeLessThan(4_000);
        expect((await presses()).at(-1)).toBe('card');
        const shot = await call('browser_screenshot', { ref });
        expect(shot.isError).toBe(false);
        expect(shot.text.includes('may show another part')).toBe(wrongSize);
      });
      // Only the target's upper edge can be scrolled into view. The advice still
      // holds after a resize under the preset, which a reset does not undo.
      await withPreset('Desktop Chrome', { gap: 0, inner: 330, tail: 187 }, async (act, presses) => {
        const wrongSize = (await (current.page as Page).frames()[1].evaluate(() => innerWidth)) !== 500;
        if (!wrongSize) return;
        const share = async () => {
          const top = await (current.page as Page).frames()[1].evaluate(() => document.querySelector('#b4')?.getBoundingClientRect().top ?? NaN);
          return (300 - top) / 36;
        };
        const click = await act('browser_click');
        expect(click.text).toContain('try again');
        expect(await share()).toBeGreaterThan(0);
        expect(await share()).toBeLessThan(0.5);
        await call('browser_resize', { width: 1_200, height: 800 });
        await call('browser_emulate', { device: null });
        const frame = (current.page as Page).frames()[1];
        await frame.waitForSelector('#b4', { state: 'attached' });
        const again = await call('browser_click', { ref: refFor(await generateSnapshot(current.page as Page), 'Target') });
        expect(again.text).toContain('open the page in a new tab');
        expect(await presses()).toEqual([]);
      });
    });

    it('says when an element picture may be off, and only then', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      for (const [device, off] of [['iPhone 13', true], ['Desktop Chrome', false], ['Desktop Chrome HiDPI', false]] as const) {
        await withPreset(device, { gap: 0, inner: 0 }, async (act) => {
          const wrongSize = (await (current.page as Page).frames()[1].evaluate(() => innerWidth)) !== 500;
          const shot = await act('browser_screenshot');
          expect(shot.isError).toBe(false);
          expect(shot.text.includes('may show another part')).toBe(off && wrongSize);
        });
      }
    });
  });
}
