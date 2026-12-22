// A target in a cross-site iframe, through the real tool handlers, on a 2x
// display (forced, so a 1x CI runner tests the same thing).
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Browser as BrowserFull, Page } from 'playwright-core';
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
  content: { type: string; text?: string; data?: string }[];
  isError?: boolean;
}>;
const tools = new Map<string, Handler>();
const server = { tool: (name: string, _d: string, _s: unknown, handler: Handler) => tools.set(name, handler) };
for (const register of [registerInteractionTools, registerInspectionTools, registerStateTools]) {
  register(server as never, { resolveWorkspaceId: async () => 'ws-test' } as never);
}
async function call(name: string, args: Record<string, unknown>) {
  const result = await tools.get(name)!(args);
  expect(result.isError ? result.content[0].text : 'ok').toBe('ok');
  return result;
}

/** `/?gap=N`: a 300 px high cross-site iframe N px down; its button is below the iframe's own fold. */
function serve(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const port = (req.headers.host ?? '').split(':').pop();
  res.setHeader('content-type', 'text/html');
  res.end(
    url.pathname === '/frame'
      ? '<div style="height:330px"></div><button aria-label="Target" style="width:120px;height:40px;border:0;background:#f00"' +
          ' onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1"></button>'
      : `<div style="height:${url.searchParams.get('gap')}px"></div>` +
          `<iframe src="http://localhost:${port}/frame" style="width:500px;height:300px;border:0"></iframe>`,
  );
}

for (const mode of MODES) {
  const h = harnessFor(mode, { suiteName: 'frameViewport', serve, args: ['--force-device-scale-factor=2'] });

  const open = async (gap: number) => {
    const page = (await h.browser().newPage({ viewport: null })) as Page;
    page.setDefaultTimeout(3_000);
    await page.goto(`${h.origin()}?gap=${gap}`);
    const frame = page.frames()[1];
    const button = await frame.waitForSelector('button', { state: 'attached' });
    current.page = page;
    return { page, button, ref: async () => refFor(await generateSnapshot(page), 'Target') };
  };

  describe(`cross-site iframe target (${mode.name})`, { timeout: 30_000 }, () => {
    it('scrolls to and captures a target in an iframe that is off screen', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      for (const tool of ['browser_scroll_into_view', 'browser_screenshot']) {
        const { page, ref } = await open(1_700);
        await call(tool, { ref: await ref() });
        expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
        await page.close();
      }
    });

    it('acts on a target below the fold of the iframe after browser_resize', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const { page, button, ref } = await open(0);
      await call('browser_resize', { width: 1_100, height: 700 });
      expect(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio])).toEqual([1_100, 700, 2]);

      const shot = await call('browser_screenshot', { ref: await ref() });
      const data = shot.content.find((part) => part.type === 'image')?.data;
      const centre = await page.evaluate(async (base64) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        return [...context.getImageData(image.width / 2, image.height / 2, 1, 1).data];
      }, data);
      // The button's red, whatever the display's colour profile does to it.
      expect(centre[0]).toBeGreaterThan(200);
      expect(centre[1]).toBeLessThan(90);

      await call('browser_click', { ref: await ref() });
      expect(await button.getAttribute('data-clicks')).toBe('1');

      // The click left the button on screen. A viewport capture is in device
      // pixels, 2 per CSS px here, and its stated scale has to say so.
      const viewportShot = await call('browser_screenshot', {});
      const image = Buffer.from(viewportShot.content.find((part) => part.type === 'image')?.data ?? '', 'base64');
      // PNG IHDR: width at byte 16.
      expect(image.readUInt32BE(16)).toBe(2_200);
      const box = await button.boundingBox();
      if (!box) throw new Error('the button has no box');
      await call('browser_click', { imageX: (box.x + box.width / 2) * 2, imageY: (box.y + box.height / 2) * 2 });
      expect(await button.getAttribute('data-clicks')).toBe('2');
      await page.close();
    });

    it('keeps the size browser_resize gave through a device reset', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      // Its own context, so that a second tab can share it like in wmux's Chrome.
      const browser = h.browser() as unknown as BrowserFull;
      const context = await browser.newContext({ viewport: null });
      const page = await context.newPage();
      await page.goto(h.origin());
      current.page = page;
      const size = () => page.evaluate(() => `${innerWidth}x${innerHeight}`);
      await call('browser_resize', { width: 1_100, height: 700 });
      // A reset with no preset before it.
      await call('browser_emulate', { device: null });
      expect(await size()).toBe('1100x700');
      await page.reload();
      expect(await size()).toBe('1100x700');
      // A preset reaches every tab of the context, and so does its reset.
      const other = await context.newPage();
      await other.goto(h.origin());
      current.page = other;
      await call('browser_emulate', { device: 'Desktop Chrome' });
      expect(await size()).toBe('1280x720');
      await call('browser_emulate', { device: null });
      await other.close();
      current.page = page;
      expect(await size()).toBe('1100x700');
      await page.reload();
      expect(await size()).toBe('1100x700');
      // A resize while a preset is on.
      await call('browser_emulate', { device: 'Desktop Chrome' });
      await call('browser_resize', { width: 800, height: 500 });
      expect(await size()).toBe('800x500');
      await page.reload();
      await expect.poll(size).toBe('800x500');
      const reset = await call('browser_emulate', { device: null });
      expect(reset.content[0].text).toContain('viewport 1100x700 restored');
      expect(await size()).toBe('1100x700');
      expect(page.viewportSize()).toBeNull();
      await call('browser_resize', { width: 900, height: 600 });
      expect(await size()).toBe('900x600');
      // A size that was replaced must not come back with the next document.
      await page.reload();
      await page.waitForTimeout(300);
      expect(await size()).toBe('900x600');
      await context.close();
    });
  });
}
