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
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/case') {
    const other = url.searchParams.has('cross') === ((req.headers.host ?? '').startsWith('localhost')) ? '127.0.0.1' : 'localhost';
    const next = url.searchParams.getAll('html');
    const inner = new URLSearchParams([...next.slice(1).map((html) => ['html', html]), ...(url.searchParams.has('cross') ? [['cross', '']] : [])]);
    return void res.end(doc((next[0] ?? '').replace('FRAME', `http://${other}:${port}/case?${inner}`)));
  }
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

const TARGET = button('target', 'position:absolute;left:200px;top:120px');
const FIXED = button('target', 'position:fixed;left:200px;top:120px');
const framed = (style: string) => `<iframe src="FRAME" style="border:4px solid;padding:3px;width:600px;height:400px;${style}"></iframe>`;
const boxed = (style: string, inner = TARGET) => `<div style="width:100px;height:100px;${style}">${inner}</div>`;

/** `element` opened in the top layer, inside a transformed track in a clipping box. */
const inTrack = (element: string, open: string) =>
  boxed('overflow:hidden', `<div style="transform:translateX(10px)">${element}</div>`) +
  `<script>document.querySelector('[data-top]').${open}()</script>`;
const TOP = 'data-top style="position:fixed;inset:0 auto auto 0;margin:0;border:0;padding:0;max-width:none;max-height:none;';

/** One document per entry, each inside the iframe of the one before. */
const CASES: { name: string; html: string[]; cross?: boolean; shown: boolean }[] = [
  ...[false, true].flatMap((cross) => [
    { name: 'an iframe', html: [framed(''), TARGET], cross, shown: true },
    { name: 'a scaled iframe', html: [framed('transform:scale(.5);transform-origin:0 0'), TARGET], cross, shown: true },
    { name: 'an iframe with the scale property', html: [framed('scale:.5 .8'), TARGET], cross, shown: true },
    { name: 'an iframe in a scaled box', html: [boxed('transform:scale(.6);transform-origin:0 0', framed('')), TARGET], cross, shown: true },
    { name: 'nested scaled iframes', html: [framed('transform:scale(.8);transform-origin:0 0'), framed('transform:scale(.5);transform-origin:0 0'), TARGET], cross, shown: true },
    { name: 'a mirrored iframe', html: [framed('transform:scaleX(-1)'), TARGET], cross, shown: true },
    { name: 'an iframe in a box turned upside down', html: [boxed('transform:rotate(180deg);width:620px;height:420px', framed('scale:.5')), TARGET], cross, shown: true },
    { name: 'mirrored iframes in each other', html: [framed('scale:-1 1'), framed('transform:scale(-.5,-.5)'), TARGET], cross, shown: true },
    { name: 'a zoomed iframe', html: [framed('zoom:.5'), TARGET], cross, shown: true },
    { name: 'a scaled iframe that clips it', html: [framed('transform:scale(.5);width:150px'), TARGET], cross, shown: false },
  ]),
  ...['paint', 'strict', 'content'].map((contain) => (
    { name: `contain: ${contain}`, html: [boxed(`contain:${contain};position:relative`)], shown: false })),
  { name: 'contain: layout, which does not clip', html: [boxed('contain:layout')], shown: true },
  { name: 'contain: paint around it', html: [boxed('contain:paint;width:400px;height:300px')], shown: true },
  ...['transform:translateX(10px)', 'translate:10px 0', 'rotate:1deg', 'scale:1.1', 'backdrop-filter:blur(1px)', 'will-change:translate'].map((style) => (
    { name: `a clipping ancestor with ${style}`, html: [boxed(`${style};overflow:hidden`)], shown: false })),
  { name: 'an open popover in a clipped track', html: [inTrack(`<div popover ${TOP}width:400px;height:300px">${TARGET}</div>`, 'showPopover')], shown: true },
  { name: 'a modal dialog in a clipped track', html: [inTrack(`<dialog ${TOP}width:400px;height:300px">${TARGET}</dialog>`, 'showModal')], shown: true },
  { name: 'a target that is itself a popover', html: [inTrack(`<button popover aria-label="target" ${TOP}left:200px;top:120px;width:100px;height:40px"></button>`, 'showPopover')], shown: true },
  { name: 'a popover that clips it', html: [inTrack(`<div popover ${TOP}width:100px;height:100px">${TARGET}</div>`, 'showPopover')], shown: false },
  { name: 'a fixed target in an inline box with a transform', html: [boxed('overflow:hidden', `<span style="transform:scale(1)">${FIXED}</span>`)], shown: true },
  { name: 'a fixed target in an inline box with a filter', html: [boxed('overflow:hidden;position:relative', `<span style="filter:blur(0px)">${FIXED}</span>`)], shown: false },
  { name: 'overflow: clip with a margin that reaches it', html: [boxed('overflow:clip;overflow-clip-margin:150px;position:relative')], shown: true },
  { name: 'overflow: clip with a margin that does not', html: [boxed('overflow:clip;overflow-clip-margin:15px;position:relative')], shown: false },
  { name: 'overflow: hidden, which has no margin', html: [boxed('overflow:hidden;overflow-clip-margin:150px;position:relative')], shown: false },
  { name: 'a clipping ancestor that does not hold it', html: [boxed('overflow:hidden')], shown: true },
];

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

    it('prints boxes whose centre presses the target, and no box that would miss', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      // Follow the window, as wmux's pages do: a forced viewport also forces a
      // pixel ratio of 1, and Chrome then misplaces cross-site frames on a 2x display.
      const newPage = h.browser().newPage as (options: { viewport: null }) => Promise<unknown>;
      const page = (await newPage.call(h.browser(), { viewport: null })) as Page;
      const wrong: string[] = [];
      for (const { name, html, cross, shown } of CASES) {
        const query = new URLSearchParams([...html.map((part) => ['html', part]), ...(cross ? [['cross', '']] : [])]);
        await page.goto(`${h.origin()}case?${query}`);
        const frame = page.frames()[html.length - 1];
        const target = await frame.waitForSelector('button', { state: 'attached' });
        await target.evaluate((node) => node.addEventListener('click', () => node.setAttribute('data-hit', '')));
        await generateSnapshot(page);
        const text = await formatRefBoxTable(
          refBoxCandidates(page), { x: 0, y: 0, width: 1_280, height: 720 }, { basis: 'viewport CSS px', budgetMs: 10_000 });
        const row = text.match(/"target" (-?\d+),(-?\d+),(\d+),(\d+)/)?.slice(1).map(Number);
        // A cross-site frame takes input a moment after it has loaded.
        for (let attempt = 0; row && attempt < 20; attempt++) {
          await page.mouse.click(row[0] + row[2] / 2, row[1] + row[3] / 2);
          if ((await target.getAttribute('data-hit')) !== null) break;
          await page.waitForTimeout(100);
        }
        const result = !row ? 'not listed' : (await target.getAttribute('data-hit')) === null ? `missed at ${row}` : 'pressed';
        if (result !== (shown ? 'pressed' : 'not listed')) wrong.push(`${name}${cross ? ' (cross-site)' : ''}: ${result}`);
      }
      expect(wrong).toEqual([]);
      await page.close();
    });
  });
}
