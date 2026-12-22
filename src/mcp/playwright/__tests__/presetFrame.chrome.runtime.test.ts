// A device preset whose pixel ratio is not the display's gives a cross-site
// iframe the wrong size on recent Chrome. Through the real tool handlers, on a
// forced 1x and 2x display: every action lands on its target.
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
  content: { type: string; text?: string; data?: string }[];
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
  return { isError: result.isError === true, text: result.content.map((part) => part.text ?? '').join('\n'), data: result.content.find((part) => part.data)?.data };
}

/** `/?gap=N&inner=M`: a 300 px high cross-site iframe N px down, its nine buttons M px down in it. */
function serve(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const port = (req.headers.host ?? '').split(':').pop();
  const query = (name: string) => Number(url.searchParams.get(name));
  // Every press is logged where it lands, on the page and in the frame.
  const log =
    '<script>window.presses = [];' +
    "addEventListener('click', (e) => presses.push(e.target.id));" +
    "addEventListener('pointerdown', (e) => presses.push(e.pointerType + ' ' + e.target.id));</script>";
  const buttons = Array.from({ length: 9 }, (_, i) =>
    `<button id="b${i}" aria-label="${i === 4 ? 'Target' : `Other ${i}`}" ` +
      `style="width:120px;height:36px;margin:2px;border:0;background:${i === 4 ? '#f00' : '#00f'}"></button>` +
      (i % 3 === 2 ? '<br>' : ''));
  res.setHeader('content-type', 'text/html');
  res.end(
    '<!doctype html><meta name="viewport" content="width=device-width">' + log +
      (url.pathname === '/frame'
        ? `<div style="height:${query('inner')}px"></div>${buttons.join('')}`
        : `<div style="height:${query('gap')}px"></div>` +
          `<iframe src="http://localhost:${port}/frame?inner=${query('inner')}" style="width:500px;height:300px;border:0"></iframe>` +
          '<div style="height:900px"></div>'),
  );
}

/** Colour of the middle pixel of a PNG, read on a page of its own. */
async function middlePixel(browser: Browser, base64: string | undefined): Promise<number[]> {
  const page = await browser.newPage();
  try {
    return await page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      if (!context) return [];
      context.drawImage(image, 0, 0);
      return [...context.getImageData(image.width / 2, image.height / 2, 1, 1).data];
    }, base64);
  } finally {
    await page.close();
  }
}

const PLACES = [{ gap: 0, inner: 0 }, { gap: 0, inner: 330 }, { gap: 1_700, inner: 0 }, { gap: 1_700, inner: 330 }];

for (const display of [1, 2]) for (const mode of MODES) {
  const h = harnessFor(mode, {
    suiteName: `presetFrame ${display}x`,
    serve,
    args: [`--force-device-scale-factor=${display}`],
  });
  const browser = () => h.browser() as unknown as Browser;

  /** A page under `device`, with a fresh snapshot's refs. */
  const open = async (device: string, place: { gap: number; inner: number }) => {
    const context = await browser().newContext({ viewport: null });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const go = async () => {
      await page.goto(`${h.origin()}?gap=${place.gap}&inner=${place.inner}`);
      await page.frames()[1].waitForSelector('#b4', { state: 'attached' });
    };
    await go();
    current.page = page;
    expect((await call('browser_emulate', { device })).isError).toBe(false);
    const read = (where: Pick<Page, 'evaluate'>) =>
      where.evaluate(() => (window as unknown as { presses: string[] }).presses);
    return {
      page,
      context,
      go,
      ref: async (name = 'Target') => refFor(await generateSnapshot(page), name),
      presses: async () => [
        ...(await read(page)).map((press) => `page ${press}`),
        ...(await read(page.frames()[1] as unknown as Page)),
      ],
      frameWidth: () => page.frames()[1].evaluate(() => innerWidth),
      ratio: () => page.evaluate(() => devicePixelRatio),
    };
  };

  describe(`device preset and a cross-site iframe (${mode.name}, ${display}x display)`, { timeout: 60_000 }, () => {
    for (const [device, pointer] of [['iPhone 13', 'touch'], ['Pixel 7', 'touch'], ['Desktop Chrome', 'mouse']] as const) {
      it(`${device}: every action lands on the target`, async (ctx) => {
        if (h.skipUnless(ctx)) return;
        for (const place of PLACES) {
          const at = `${place.gap}/${place.inner}`;
          const click = await open(device, place);
          expect([at, (await call('browser_click', { ref: await click.ref() })).isError]).toEqual([at, false]);
          await expect.poll(async () => [at, ...(await click.presses())]).toEqual([at, `${pointer} b4`, 'b4']);
          await click.context.close();

          const shot = await open(device, place);
          const picture = await call('browser_screenshot', { ref: await shot.ref() });
          const [red, green, blue] = await middlePixel(browser(), picture.data);
          expect([at, red > 200, green < 90, blue < 90]).toEqual([at, true, true, true]);
          await shot.context.close();
        }
      });
    }

    it('switches the ratio once, says so, and keeps it over a navigation', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const t = await open('iPhone 13', { gap: 0, inner: 0 });
      const other = await t.context.newPage();
      expect(await t.ratio()).toBe(3);
      const first = await call('browser_hover', { ref: await t.ref() });
      expect(first.text).toContain(`switched from 3 to ${display}`);
      expect(await t.ratio()).toBe(display);
      expect(await t.frameWidth()).toBe(500);
      expect(await other.evaluate(() => devicePixelRatio)).toBe(display);
      await t.go();
      await expect.poll(t.ratio).toBe(display);
      expect(await t.frameWidth()).toBe(500);
      const second = await call('browser_click', { ref: await t.ref() });
      expect(second.text).toContain('(touch tap)');
      expect(second.text).not.toContain('switched');
      await expect.poll(t.presses).toEqual(['touch b4', 'b4']);
      // Set again, twice, the preset has its own ratio again, and is switched again.
      await call('browser_emulate', { device: 'iPhone 13' });
      await call('browser_emulate', { device: 'iPhone 13' });
      expect(await t.ratio()).toBe(3);
      expect((await call('browser_click', { ref: await t.ref() })).text).toContain(`switched from 3 to ${display}`);
      await t.context.close();
    });

    it('leaves a preset alone for a target outside a cross-site iframe', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const t = await open('iPhone 13', { gap: 0, inner: 0 });
      await t.page.goto(`${h.origin()}frame?inner=0`);
      const click = await call('browser_click', { ref: await t.ref() });
      expect(click.text).not.toContain('switched');
      expect(await t.ratio()).toBe(3);
      await t.context.close();
    });
  });
}
