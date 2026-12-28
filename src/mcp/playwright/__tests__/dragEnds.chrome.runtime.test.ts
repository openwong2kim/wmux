// browser_drag through the real tool handler: both ends are brought on screen
// first, or nothing is pressed. The page logs where each press and release lands.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Browser } from 'playwright-core';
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
import { registerInteractionTools } from '../tools/interaction';
import { registerStateTools } from '../tools/state';
import { refFor } from './egoCorpus/_support';

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text?: string }[]; isError?: boolean }>;
const tools = new Map<string, Handler>();
const server = { tool: (name: string, _d: string, _s: unknown, handler: Handler) => tools.set(name, handler) };
for (const register of [registerInteractionTools, registerStateTools]) {
  register(server as never, { resolveWorkspaceId: async () => 'ws-test' } as never);
}
async function call(name: string, args: Record<string, unknown>) {
  const handler = tools.get(name);
  if (!handler) throw new Error(`no tool ${name}`);
  const result = await handler(args);
  return { isError: result.isError === true, text: result.content.map((part) => part.text ?? '').join('\n') };
}

/** Markup of a target at `at`; `id="target"` is where the release has to land. */
const TARGETS = {
  tall: (at: string) => `<button id="target" aria-label="Target" style="position:absolute;width:120px;height:700px;${at}"></button>`,
  // The label lets the pointer through to the drop zone around it.
  label: (at: string) =>
    `<div id="target" style="position:absolute;width:200px;height:80px;${at}">` +
    '<div role="button" aria-label="Target" style="pointer-events:none;margin:20px;height:40px">Drop here</div></div>',
  // The button is in a shadow root, and what it shows is slotted in from the page.
  slotted: (at: string) =>
    `<my-card id="target" style="position:absolute;${at}"><span style="display:block;width:120px;height:40px">Card</span></my-card>` +
    '<script>customElements.define("my-card", class extends HTMLElement { constructor() { super();' +
    ' this.attachShadow({ mode: "open" }).innerHTML = "<div role=button aria-label=Target><slot></slot></div>"; } })</script>',
};

interface Layout {
  /** Px above the source, and from the source to the target, in their document. */
  gap: number;
  apart: number;
  /** A header fixed over the top of the page. */
  header?: boolean;
  /** Px above a cross-site iframe that holds both ends; without it they are in the page. */
  frameAt?: number;
  frameStyle?: string;
  /** What the target is, in place of a 40 px high button. */
  target?: keyof typeof TARGETS;
  /** Both ends side by side in a horizontal scroller, this many px in. */
  across?: number;
}

function serve(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const layout = JSON.parse(url.searchParams.get('layout') ?? '{}') as Layout;
  const port = (req.headers.host ?? '').split(':').pop();
  const end = (id: string, name: string, at: string) =>
    `<button id="${id}" aria-label="${name}" style="position:absolute;width:120px;height:40px;${at}"></button>`;
  const ends = layout.across !== undefined
    ? '<div id="scroller" style="position:relative;width:500px;height:200px;overflow:auto"><div style="width:3000px;height:10px"></div>' +
      end('source', 'Source', `top:50px;left:${layout.across}px`) +
      end('target', 'Target', `top:50px;left:${layout.across + 300}px`) + '</div>'
    : end('source', 'Source', `left:40px;top:${layout.gap}px`) +
      (layout.target ? TARGETS[layout.target] : (at: string) => end('target', 'Target', at))(`left:40px;top:${layout.gap + layout.apart}px`) +
      `<div style="height:${layout.gap + Math.max(layout.apart, 0) + 1_500}px"></div>`;
  const framed = layout.frameAt !== undefined && url.pathname !== '/frame';
  res.setHeader('content-type', 'text/html');
  res.end(
    '<!doctype html><meta name="viewport" content="width=device-width"><style>body{margin:0}button{touch-action:none}</style>' +
      '<script>window.log = []; for (const type of ["pointerdown", "pointerup"])' +
      ' addEventListener(type, (e) => log.push(type.slice(7) + " " +' +
      ' (document.elementFromPoint(e.clientX, e.clientY)?.closest("[id]")?.id || "nothing")), true);</script>' +
      (layout.header ? '<div id="header" style="position:fixed;z-index:9;top:0;left:0;right:0;height:80px;background:#ddd"></div>' : '') +
      (framed
        ? `<div style="height:${layout.frameAt}px"></div>` +
          `<iframe src="http://localhost:${port}/frame?layout=${encodeURIComponent(JSON.stringify(layout))}" style="width:500px;height:300px;border:0;${layout.frameStyle ?? ''}"></iframe>` +
          '<div style="height:1500px"></div>'
        : ends),
  );
}

for (const mode of MODES) {
  const h = harnessFor(mode, { suiteName: 'dragEnds', serve });
  const browser = () => h.browser() as unknown as Browser;

  /** Drag from Source to Target on a fresh 800x600 page. */
  const drag = async (layout: Layout, device?: string) => {
    const context = await browser().newContext({ viewport: null });
    try {
      const page = await context.newPage();
      current.page = page;
      // Not a Playwright viewport: its pixel ratio of 1 gives a cross-site iframe
      // the wrong size on a 2x display.
      const sized = device ? call('browser_emulate', { device }) : call('browser_resize', { width: 800, height: 600 });
      expect((await sized).isError).toBe(false);
      await page.goto(`${h.origin()}?layout=${encodeURIComponent(JSON.stringify(layout))}`);
      const frame = () => page.frames().find((f) => f.url().includes('/frame')) ?? page.mainFrame();
      await expect.poll(() => frame().evaluate(() => document.readyState === 'complete' && !!document.querySelector('#target')).catch(() => false)).toBe(true);
      const snapshot = await generateSnapshot(page);
      const result = await call('browser_drag', { sourceRef: refFor(snapshot, 'Source'), targetRef: refFor(snapshot, 'Target') });
      await page.waitForTimeout(200);
      const logs = await Promise.all(page.frames().map((f) => f.evaluate(() => (window as unknown as { log: string[] }).log)));
      return { ...result, log: logs.flat(), scrolled: await page.evaluate(() => scrollY) };
    } finally {
      await context.close();
    }
  };

  describe(`dragEnds ${mode.name}`, { timeout: 120_000 }, () => {
    it.for<[string, Layout, string?]>([
      ['both ends below the fold', { gap: 1_700, apart: 150 }],
      ['ends that fit only when the source is not centred', { gap: 1_700, apart: 500 }],
      ['a target above the source', { gap: 1_700, apart: -450 }],
      ['ends beside each other in a horizontal scroller', { gap: 0, apart: 0, across: 1_500 }],
      ['a cross-site iframe below the fold', { gap: 20, apart: 150, frameAt: 1_700 }],
      ['ends below the fold of a cross-site iframe that is below the fold', { gap: 900, apart: 150, frameAt: 1_700 }],
      ['a cross-site iframe with padding and a border', { gap: 20, apart: 150, frameAt: 1_700, frameStyle: 'padding:40px;border:12px solid' }],
      ['a scaled cross-site iframe', { gap: 20, apart: 150, frameAt: 1_700, frameStyle: 'transform:scale(.6)' }],
      ['a target taller than the window', { gap: 1_700, apart: 400, target: 'tall' }],
      ['a label that lets the pointer through', { gap: 1_700, apart: 150, target: 'label' }],
      ['slotted content in a web component', { gap: 1_700, apart: 150, target: 'slotted' }],
      ['a touch drag under a phone preset', { gap: 1_700, apart: 150 }, 'iPhone 13'],
    ])('lands on both ends: %s', async ([, layout, device], ctx) => {
      if (h.skipUnless(ctx)) return;
      const result = await drag(layout, device);
      expect(result).toMatchObject({ isError: false, log: ['down source', 'up target'] });
      if (device) expect(result.text).toContain('(touch drag)');
    });

    it('does not scroll when both ends show', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      expect(await drag({ gap: 100, apart: 200 })).toMatchObject({ isError: false, log: ['down source', 'up target'], scrolled: 0 });
    });

    it.for<[string, Layout, string]>([
      ['the ends are too far apart', { gap: 1_700, apart: 1_200 }, 'element_not_visible'],
      ['a fixed header covers the target', { gap: 1_700, apart: -500, header: true }, 'element_not_interactable'],
    ])('presses nothing when %s', async ([, layout, code], ctx) => {
      if (h.skipUnless(ctx)) return;
      const result = await drag(layout);
      expect(result).toMatchObject({ isError: true, log: [] });
      expect(result.text).toContain('effect_state: none');
      expect(result.text).toContain(code);
    });
  });
}
