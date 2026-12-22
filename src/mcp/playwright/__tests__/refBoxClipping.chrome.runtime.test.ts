// browser_screenshot refs:true lists only what the picture shows: a box that an
// iframe or a scroll container clips away lies over some other element, and a
// click on it would press that one.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { MODES, harnessFor } from '../../../test-utils/realBrowserHarness';
import { formatRefBoxTable, refBoxCandidates } from '../screenshotRefs';
import { generateSnapshot } from '../snapshot';

const button = (name: string, style = '') =>
  `<button aria-label="${name}" style="display:block;box-sizing:border-box;width:100px;height:40px;margin:0;${style}"></button>`;
const scroller = (style: string, inner: string) => `<div style="width:200px;height:60px;${style}">${inner}</div>`;

const FRAME = button('frame shown') + '<div style="height:30px"></div>' + button('frame partly') + button('frame hidden');

function serve(req: IncomingMessage, res: ServerResponse): void {
  const port = (req.headers.host ?? '').split(':').pop();
  const doc = (body: string) => `<!doctype html><style>body{margin:0}</style>${body}`;
  const iframe = (host: string, top: number) =>
    `<iframe src="http://${host}:${port}/frame" style="position:absolute;left:10px;top:${top}px;width:300px;height:80px;border:5px solid;padding:3px"></iframe>`;
  res.setHeader('content-type', 'text/html');
  res.end(
    req.url === '/frame'
      ? doc(FRAME)
      : doc(
          iframe('127.0.0.1', 0) + iframe('localhost', 200) +
            `<div style="position:absolute;left:400px;top:0">${
              scroller('overflow:auto', button('scroll shown') + button('scroll partly') + button('scroll hidden')) +
              scroller('overflow:hidden', '<div style="height:100px"></div>' + button('escapes', 'position:fixed;left:700px;top:20px')) +
              scroller('overflow:visible', '<div style="height:80px"></div>' + button('overflows'))
            }</div><div style="height:3000px"></div>${button('far below')}`,
        ),
  );
}

for (const mode of MODES) {
  const h = harnessFor(mode, { suiteName: 'refBoxClipping', serve });

  describe(`ref boxes (${mode.name})`, { timeout: 30_000 }, () => {
    it('lists the visible part, and nothing for a target clipped away', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const page = (await h.browser().newPage()) as Page;
      await page.goto(h.origin());
      await generateSnapshot(page);
      const table = async (area: { x: number; y: number; width: number; height: number }) =>
        (await formatRefBoxTable(refBoxCandidates(page), area, { basis: 'viewport CSS px', budgetMs: 10_000 }))
          .split('\n')
          .flatMap((line) => line.match(/"(.+)" (\S+)$/)?.slice(1).join(' ') ?? []);

      const viewport = await table({ x: 0, y: 0, width: 1_280, height: 720 });
      expect(viewport.sort()).toEqual(
        [
          'escapes 700,20,100,40',
          // The same-site frame, then the cross-site one: 5 px border, 3 px padding.
          'frame partly 18,78,100,10',
          'frame partly 18,278,100,10',
          'frame shown 18,8,100,40',
          'frame shown 18,208,100,40',
          'overflows 400,200,100,40',
          'scroll partly 400,40,100,20',
          'scroll shown 400,0,100,40',
        ].sort(),
      );
      // A fullPage capture also shows what is below the viewport.
      const fullPage = await table({ x: 0, y: 0, width: 1_280, height: 4_000 });
      expect(fullPage).toContain('far below 0,3000,100,40');
      expect(fullPage).toHaveLength(viewport.length + 1);
      await page.close();
    });
  });
}
