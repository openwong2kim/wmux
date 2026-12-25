// A ref keeps working when Chrome and Playwright name its element differently.
// The snapshot takes Chrome's name, which has CSS applied (text-transform, a
// counter or a quote mark before the text); getByRole works its own out from
// the DOM, so a search for Chrome's name finds nothing.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { MODES, harnessFor } from '../../../test-utils/realBrowserHarness';

const current = vi.hoisted(() => ({ page: null as unknown }));
vi.mock('../../wmux-client', () => ({ sendRpc: async () => ({ token: null }) }));
vi.mock('../PlaywrightEngine', () => ({
  PlaywrightEngine: { getInstance: () => ({ getPageForScope: async () => current.page, resolveWorkspaceBackend: async () => 'chrome' }) },
}));

import { clearElementCache, getSmartSnapshot, listSmartElementsOnPage, resolveSmartRefLocator, StaleSmartRefError } from '../dom-intelligence';
import { refBoxCandidates } from '../screenshotRefs';
import { generateSnapshot, resolveRef } from '../snapshot';
import { registerInteractionTools } from '../tools/interaction';
import { refFor } from './egoCorpus/_support';

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text?: string }[] }>;
const tools = new Map<string, Handler>();
registerInteractionTools(
  { tool: (name: string, _d: string, _s: unknown, handler: Handler) => tools.set(name, handler) } as never,
  { resolveWorkspaceId: async () => 'ws-test' } as never,
);

const field = (id: string, label: string) => `<div><label class="${id}" for="${id}">${label}</label><input id="${id}"></div>`;
const FIELDS =
  '<style>.upper,#login{text-transform:uppercase}.req::after{content:" Required *";text-transform:uppercase}' +
  '.quoted::before{content:open-quote}.quoted::after{content:close-quote}</style>' +
  field('upper', 'Token') + field('req', 'Name') + field('quoted', 'Title') + '<button id="login">Log in</button>' +
  '<select aria-label="Policy"><option value="t">Test</option><option value="r">Release</option></select><input id="unnamed" type="range">';
/** What Chrome calls each of them, by id. */
const NAMES = { upper: 'TOKEN', req: 'Name REQUIRED *', quoted: '“Title”', login: 'LOG IN' };
const WHERE = ['', 'same', 'cross', 'nested'];

function serve(req: IncomingMessage, res: ServerResponse): void {
  const port = (req.headers.host ?? '').split(':').pop();
  res.setHeader('content-type', 'text/html; charset=utf-8');
  const body = {
    '/same': `<iframe src="http://127.0.0.1:${port}/"></iframe>`,
    '/cross': `<iframe src="http://localhost:${port}/"></iframe>`,
    '/nested': `<iframe src="http://localhost:${port}/inner"></iframe>`,
    '/inner': '<iframe src="/"></iframe>',
  }[req.url ?? '/'] ?? FIELDS;
  res.end(`<!doctype html>${body}`);
}

for (const mode of MODES) {
  const h = harnessFor(mode, { suiteName: 'refByNode', serve });

  describe(`refs by node (${mode.name})`, { timeout: 30_000 }, () => {
    it('finds the element whose name CSS changed, also in a same-site and a cross-site iframe, and one inside the other', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const page = (await h.browser().newPage()) as Page;
      const found: Record<string, string | null | undefined> = {};
      for (const where of WHERE) {
        await page.goto(`${h.origin()}${where}`);
        const snapshot = await generateSnapshot(page);
        for (const name of Object.values(NAMES)) {
          const el = await resolveRef(page, refFor(snapshot, name));
          found[`${where} ${name}`] = await el?.getAttribute('id');
        }
      }
      expect(found).toEqual(
        Object.fromEntries(WHERE.flatMap((where) => Object.entries(NAMES).map(([id, name]) => [`${where} ${name}`, id]))),
      );
      await page.close();
    });

    it('browser_fill types by such a ref, and names browser_select for a <select>', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const page = (await h.browser().newPage()) as Page;
      current.page = page;
      await page.goto(h.origin());
      const snapshot = await generateSnapshot(page);
      const fill = tools.get('browser_fill') as Handler;
      const typed = await fill({ fields: [{ ref: refFor(snapshot, 'TOKEN'), value: 'abc' }] });
      expect(typed.content[0].text).toContain('Filled 1/1');
      expect(await page.inputValue('#upper')).toBe('abc');
      const chosen = await fill({ fields: [{ ref: refFor(snapshot, 'Policy'), value: 'r' }] });
      expect(chosen.content[0].text).toContain('choose its option with browser_select');
      expect(chosen.content[0].text).toMatch(/effect_state: none\nerror_code: element_not_interactable$/);
      await page.close();
    });

    it('smart refs find such elements too: to click, to type and to measure', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      clearElementCache();
      const page = (await h.browser().newPage()) as Page;
      current.page = page;
      await page.goto(h.origin());
      await getSmartSnapshot(page);
      const elements = listSmartElementsOnPage(page);
      const smart = (name: string) => elements.find((e) => e.name === name)?.ref as number;
      const found: Record<string, string | null> = {};
      for (const name of Object.values(NAMES)) {
        found[name] = await (await resolveSmartRefLocator(page, smart(name))).getAttribute('id');
      }
      expect(found).toEqual(Object.fromEntries(Object.entries(NAMES).map(([id, name]) => [name, id])));

      await page.evaluate(() => document.querySelector('#login')?.addEventListener('click', () => { document.title = 'clicked'; }));
      const clicked = await (tools.get('browser_click') as Handler)({ smartRef: smart('LOG IN') });
      expect(clicked.content[0].text).toContain('Clicked');
      expect(await page.title()).toBe('clicked');
      const typed = await (tools.get('browser_type') as Handler)({ smartRef: smart('TOKEN'), text: 'abc' });
      expect(typed.content[0].text).toContain('effect_state: committed');
      expect(await page.inputValue('#upper')).toBe('abc');

      const measured = (await refBoxCandidates(page)).find((c) => c.param === 'smartRef' && c.name === 'LOG IN');
      expect(await measured?.measure(2_000)).toMatchObject({ width: expect.any(Number) });

      await page.evaluate(() => { (document.querySelector('#login') as HTMLElement).textContent = 'Log out'; });
      await expect(resolveSmartRefLocator(page, smart('LOG IN'))).rejects.toBeInstanceOf(StaleSmartRefError);
      clearElementCache();
      await page.close();
    });

    it('smart refs find such an element on a page with more elements than the ref map holds', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      clearElementCache();
      const page = (await h.browser().newPage()) as Page;
      await page.goto(h.origin());
      // SMART_REF_IDENTITY_CAP is 5000; over it the map is dropped after the listing.
      await page.evaluate(() => {
        document.body.insertAdjacentHTML('beforeend', Array.from({ length: 5_001 }, (_, i) => `<button>b${i}</button>`).join(''));
      });
      await getSmartSnapshot(page);
      const elements = listSmartElementsOnPage(page);
      expect(elements.length).toBeGreaterThan(5_000);
      const login = elements.find((e) => e.name === 'LOG IN')?.ref as number;
      expect(await (await resolveSmartRefLocator(page, login)).getAttribute('id')).toBe('login');
      clearElementCache();
      await page.close();
    });

    it('leaves nothing in the page', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const page = (await h.browser().newPage()) as Page;
      await page.goto(h.origin());
      const snapshot = await generateSnapshot(page);
      const state = () => page.evaluate(() => [document.documentElement.outerHTML, Object.getOwnPropertyNames(globalThis).length]);
      const before = await state();
      expect(await resolveRef(page, refFor(snapshot, 'LOG IN'))).not.toBeNull();
      expect(await state()).toEqual(before);
      await page.close();
    });

    it('keeps to the time it is given while the page is blocked', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const page = (await h.browser().newPage()) as Page;
      await page.goto(h.origin());
      const ref = refFor(await generateSnapshot(page), 'LOG IN');
      // Blocks only once getByRole has had its (empty) answer.
      const context = page.context();
      const open = context.newCDPSession.bind(context);
      const spy = vi.spyOn(context, 'newCDPSession').mockImplementation(async (target) => {
        const session = await open(target);
        void page.evaluate(() => { const end = Date.now() + 2_000; while (Date.now() < end); }).catch(() => undefined);
        return session;
      });
      const started = Date.now();
      expect(await resolveRef(page, ref, { timeout: 200 })).toBeNull();
      expect(Date.now() - started).toBeLessThan(1_500);
      spy.mockRestore();
      await page.close();
    });

    it('does not find an element that was removed or hidden, or that is called something else by now', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const page = (await h.browser().newPage()) as Page;
      await page.goto(h.origin());
      const snapshot = await generateSnapshot(page);
      const login = refFor(snapshot, 'LOG IN');
      const token = refFor(snapshot, 'TOKEN');
      const hidden = refFor(snapshot, 'Name REQUIRED *');
      const unnamed = refFor(snapshot, 'slider');
      await page.evaluate(() => {
        (document.querySelector('#login') as HTMLElement).textContent = 'Log out';
        document.querySelector('#upper')?.remove();
        document.querySelector('#req')?.setAttribute('style', 'display:none');
        document.querySelector('#unnamed')?.setAttribute('style', 'display:none');
      });
      expect(await resolveRef(page, login)).toBeNull();
      expect(await resolveRef(page, token)).toBeNull();
      expect(await resolveRef(page, hidden)).toBeNull();
      expect(await resolveRef(page, unnamed)).toBeNull();
      await page.close();
    });
  });
}
