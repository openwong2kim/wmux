// browser.drag.cdp, the drag of the built-in browser pane, through the real
// handler with a real Chrome page behind webContents.debugger. The page logs
// where the press and the release land.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BrowserWindow } from 'electron';
import type { Browser, CDPSession } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { MODES, harnessFor } from '../../../../test-utils/realBrowserHarness';
import type { RpcMethod } from '../../../../shared/rpc';

const current = vi.hoisted(() => ({ cdp: null as unknown, sent: (_method: string, _params?: object): void => undefined }));
vi.mock('electron', () => {
  const wc = {
    isDestroyed: () => false,
    getUserAgent: () => 'real-ua',
    on: () => undefined,
    off: () => undefined,
    once: () => undefined,
    debugger: {
      sendCommand: (method: string, params?: object) => {
        current.sent(method, params);
        return (current.cdp as CDPSession).send(method as never, params as never);
      },
      isAttached: () => true,
      attach: () => undefined,
      on: () => undefined,
      removeListener: () => undefined,
    },
  };
  return { webContents: { fromId: () => wc } };
});
vi.mock('../../../security/navigationPolicy', () => ({ validateResolvedNavigationUrl: async () => ({ valid: true }) }));
vi.mock('../_bridge', () => ({ sendToRenderer: async () => ({ ok: true }) }));

import { BrowserAgentControl } from '../../../browser-session/BrowserAgentControl';
import { RpcRouter } from '../../RpcRouter';
import { registerBrowserRpc } from '../browser.rpc';
import { dispatchAsClaimedCaller } from './claimedCaller';

const TARGET = { surfaceId: 'surface-own', targetId: 'T-own', webContentsId: 7, workspaceId: 'ws-a' };
const control = new BrowserAgentControl({ emit: () => undefined, cancelInFlight: () => undefined });
const router = dispatchAsClaimedCaller(new RpcRouter());
registerBrowserRpc(router, () => null as unknown as BrowserWindow, {
  getTarget: () => TARGET,
  ensureAwake: async () => null,
  listTargets: () => [TARGET],
  getCdpPort: () => 18800,
  setCaptureCleanup: () => undefined,
  setCaptureAttach: () => undefined,
  withAutomationLease: async (_id: string, fn: () => Promise<unknown>) => fn(),
  acquireRpcLease: () => 'lease',
  renewRpcLease: () => true,
  releaseRpcLease: () => true,
} as never, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, control);

const button = (id: string, style: string) => `<button id="${id}" style="width:120px;height:40px;${style}"></button>`;
const SIDEBAR = button('source', 'position:fixed;left:600px;top:200px');
/** Pages of their own, for what a plain column cannot show. */
const PAGES = {
  stickyHeader:
    SIDEBAR + '<div id="list" style="height:300px;width:300px;overflow:auto"><div id="header" style="position:sticky;top:0;height:60px;background:#ddd"></div>' +
    `<div style="height:300px"></div>${button('target', '')}<div style="height:900px"></div></div><script>list.scrollTop = 350</script>`,
  slottedScroller:
    SIDEBAR + `<scroll-area style="display:block;height:300px;width:300px"><div style="height:450px"></div>${button('target', '')}<div style="height:900px"></div></scroll-area>` +
    '<script>customElements.define("scroll-area", class extends HTMLElement { constructor() { super();' +
    ' this.attachShadow({ mode: "open" }).innerHTML = "<div style=overflow:auto;height:100%><slot></slot></div>"; } })</script>',
  clippedSideways:
    `<div style="height:100vh;overflow-x:clip"><div style="height:1300px"></div>${button('source', 'display:block')}<div style="height:200px"></div>${button('target', 'display:block')}<div style="height:1500px"></div></div>`,
  // As a sortable list does: what the pointer was last over is where the item goes.
  followsPointer:
    `${button('source', 'position:fixed;left:40px;top:100px')}${button('target', 'position:fixed;left:40px;top:400px')}<script>let over = '';` +
    ' addEventListener("pointermove", (e) => { if (e.buttons) over = document.elementFromPoint(e.clientX, e.clientY)?.id || "nothing"; });' +
    ' addEventListener("pointerup", () => log.push("dropped on " + over)); addEventListener("click", (e) => log.push("clicked " + e.target.id));</script>',
  heldKeys:
    `${button('source', 'position:fixed;left:40px;top:100px')}${button('target', 'position:fixed;left:40px;top:400px')}<script>log.length = 0;` +
    ' for (const type of ["mousedown", "mousemove", "mouseup", "click", "keydown", "keyup"]) addEventListener(type, (e) => { if (type !== "mousemove" || e.buttons)' +
    ' log.push([type, e.shiftKey && "shift", e.altKey && "alt", e.metaKey && "meta", e.ctrlKey && "control"].filter(Boolean).join(" ")); });</script>',
  links:
    '<div id="plain" style="height:40px">x</div><a id="link" href="#to" style="display:block;height:40px"><b id="inner">x</b></a><x-box id="box" style="display:block;height:40px"></x-box><iframe id="frame" srcdoc="x" style="display:block;height:40px"></iframe><a id="bare" style="display:block;height:40px">x</a>' +
    '<script>log.length = 0; addEventListener("click", (e) => { e.preventDefault(); log.push("click"); }); box.attachShadow({ mode: "open" }).innerHTML = "<a href=#to style=display:block;height:40px>x</a>";</script>',
  movesOnHover:
    SIDEBAR + `<div id="space" style="height:100px"></div>${button('target', '')}<script>source.addEventListener("mouseenter", () => { space.style.height = "300px"; })</script>`,
};

interface Layout {
  page?: keyof typeof PAGES;
  /** Px above the source, and from the source to the target. */
  gap: number;
  apart: number;
  /** A header fixed over the top of the page. */
  header?: boolean;
  /** Height of the target, 40 without it. */
  height?: number;
  /** Both ends are in a 300 px high scroller at the top of the page. */
  scroller?: boolean;
  /** Start scrolled this far down, with the ends that much further down too. */
  above?: number;
}

function serve(req: IncomingMessage, res: ServerResponse): void {
  const { page, gap: from, apart, header, height, scroller, above = 0 } = JSON.parse(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('layout') ?? '{"gap":0,"apart":0}') as Layout;
  const gap = from + above;
  const end = (id: string, top: number, tall = 40) =>
    `<button id="${id}" style="position:absolute;left:40px;top:${top}px;width:120px;height:${tall}px"></button>`;
  res.setHeader('content-type', 'text/html');
  res.end(
    '<!doctype html><script>window.log = []; for (const type of ["pointerdown", "pointerup"])' +
      ' addEventListener(type, (e) => log.push(type.slice(7) + " " +' +
      ' (document.elementFromPoint(e.clientX, e.clientY)?.id || "nothing")), true);</script>' +
      (page ? PAGES[page] : (header ? '<div id="header" style="position:fixed;z-index:9;top:0;left:0;right:0;height:80px;background:#ddd"></div>' : '') +
      (scroller ? '<div style="position:relative;height:300px;overflow:auto">' : '') +
      end('source', gap) + end('target', gap + apart, height) + `<div style="height:${gap + Math.max(apart, 0) + 1_500}px"></div>` +
      (scroller ? '</div>' : '')),
  );
}

for (const mode of MODES) {
  const h = harnessFor(mode, { suiteName: 'browser.drag.cdp', serve });

  const drag = async (layout: Layout, method = 'browser.drag.cdp', more: object = {}) => {
    const context = await (h.browser() as unknown as Browser).newContext({ viewport: { width: 800, height: 600 } });
    try {
      const page = await context.newPage();
      await page.goto(`${h.origin()}?layout=${encodeURIComponent(JSON.stringify(layout))}`);
      await page.evaluate((y) => scrollTo(0, y), layout.above ?? 0);
      current.cdp = await context.newCDPSession(page);
      const response = await router.dispatch({
        id: 'drag',
        method: method as RpcMethod,
        params: { ...(method === 'browser.drag.cdp' ? { sourceSelector: '#source', targetSelector: '#target' } : { selector: '#source' }), workspaceId: 'ws-a', ...more },
      });
      await page.waitForTimeout(200);
      return { ok: response.ok, error: response.ok ? '' : response.error, log: await page.evaluate(() => (window as unknown as { log: string[] }).log), scrolled: await page.evaluate(() => scrollY) };
    } finally {
      await context.close();
    }
  };

  describe(`browser.drag.cdp ${mode.name}`, { timeout: 120_000 }, () => {
    it('tells the held keys with the mouse gesture, and presses none', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const page = { gap: 0, apart: 0, page: 'heldKeys' } as const;
      const events = async (method: string, more: object) => (await drag(page, method, more)).log.filter((l) => !l.startsWith('pointer') && !/^(?:down|up) /.test(l));
      expect(await events('browser.click.cdp', { modifiers: ['Shift', 'Alt'] })).toEqual(['mousedown shift alt', 'mouseup shift alt', 'click shift alt']);
      expect(await events('browser.click.cdp', {})).toEqual(['mousedown', 'mouseup', 'click']);
      const dragged = await events('browser.drag.cdp', { modifiers: ['Meta'] });
      expect(dragged.length).toBeGreaterThan(3);
      expect(dragged.filter((l) => !l.endsWith(' meta'))).toEqual([]);
      expect(await drag(page, 'browser.click.cdp', { modifiers: ['Hyper'] })).toMatchObject({ ok: false, log: [] });
    });

    it('refuses Alt on a link, whatever part of it is named, and clicks elsewhere', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const click = async (id: string, ...modifiers: string[]) => {
        const { ok, error, log } = await drag({ gap: 0, apart: 0, page: 'links' }, 'browser.click.cdp', { selector: `#${id}`, modifiers });
        return ok ? log.filter((l) => l === 'click') : error;
      };
      for (const id of ['link', 'inner', 'box', 'frame']) expect(await click(id, 'Alt'), id).toContain('would save it as a file');
      for (const id of ['plain', 'bare']) expect(await click(id, 'Alt'), id).toEqual(['click']);
      expect(await click('link', 'Shift')).toEqual(['click']);
    });

    it('a drag the user stops is dropped where it began, and is no click there', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const whole: string[] = [];
      current.sent = (method, params) => { if (method === 'Input.dispatchMouseEvent' && (params as { buttons?: number }).buttons) whole.push(method); };
      try {
        expect((await drag({ gap: 0, apart: 0, page: 'followsPointer' })).log).toContain('dropped on target');
        // During the press itself, and during the last move, over the target.
        for (const at of [1, whole.length]) {
          let held = 0;
          current.sent = (method, params) => {
            if (method === 'Input.dispatchMouseEvent' && (params as { buttons?: number }).buttons && ++held === at) control.apply(TARGET.surfaceId, 'takeOver');
          };
          const result = await drag({ gap: 0, apart: 0, page: 'followsPointer' });
          expect(result, `stopped at ${at}`).toMatchObject({ ok: false, log: ['down source', 'up source', 'dropped on source'] });
          control.apply(TARGET.surfaceId, 'handBack');
        }
      } finally {
        current.sent = () => undefined;
      }
    });

    it.for<[string, Layout]>([
      ['both showing', { gap: 100, apart: 400 }],
      ['both below the fold', { gap: 1_700, apart: 150 }],
      ['ends that fit only when the source is not centred', { gap: 1_700, apart: 500 }],
      ['a target above the source', { gap: 1_700, apart: -450 }],
      ['a target taller than the pane', { gap: 1_700, apart: 400, height: 900 }],
      ['a source under a fixed header', { gap: 20, apart: 300, header: true, above: 1_000 }],
      ['both far down in a scroller', { gap: 900, apart: 120, scroller: true }],
      ['a target under the sticky header of a list', { gap: 0, apart: 0, page: 'stickyHeader' }],
      ["a target out of sight in a web component's scroller", { gap: 0, apart: 0, page: 'slottedScroller' }],
      ['a wrapper that clips only sideways', { gap: 0, apart: 0, page: 'clippedSideways', above: 1_200 }],
      ['a target that moves when the pointer reaches the source', { gap: 0, apart: 0, page: 'movesOnHover' }],
    ])('presses the source and releases on the target: %s', async ([, layout], ctx) => {
      if (h.skipUnless(ctx)) return;
      expect(await drag(layout)).toMatchObject({ ok: true, log: ['down source', 'up target'] });
    });

    it('does not scroll when both ends show', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      expect(await drag({ gap: 100, apart: 400 })).toMatchObject({ ok: true, scrolled: 0 });
    });

    it.for<[string, Layout, string]>([
      ['the ends are too far apart', { gap: 1_700, apart: 1_200 }, 'do not show at the same time'],
      ['a fixed header covers the target', { gap: 1_700, apart: -500, header: true }, 'covering the target'],
    ])('presses nothing when %s', async ([, layout, reason], ctx) => {
      if (h.skipUnless(ctx)) return;
      const result = await drag(layout);
      expect(result).toMatchObject({ ok: false, log: [] });
      expect(result.error).toContain(reason);
    });
  });
}
