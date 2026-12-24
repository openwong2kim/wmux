// What a person typed into a bot's page, read by the bot afterwards: on a real
// Chrome page, with the scripts the browser tools send.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebContents } from 'electron';
import type { Browser, CDPSession, Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { buildDomSnapshotExpression, getSmartSnapshotViaEval } from '../../../mcp/playwright/dom-intelligence';
import { MODES, harnessFor } from '../../../test-utils/realBrowserHarness';
import { evaluateInFrame, FrameWorlds, type CdpSend } from '../frameAccess';
import { FILLED, maskedWorldsOf, personLeaves, personOpens, readsMasked } from '../maskedReads';

const SECRET = 'hunter2-4242';
function serve(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader('content-type', 'text/html');
  const form = `<label>Name <input id=n></label><input id=p type=password><textarea id=t></textarea><input id=num type=number>
    <select id=s><option value="">-<option value=choice-9>Ninth</select><div id=e contenteditable style="height:24px"></div><input id=empty><input type=submit value=Send><p>Hello</p>`;
  res.end(`<!doctype html><title>x</title><body style="margin:0;font:20px monospace">${form}${req.url === '/' ? `<iframe id=f srcdoc="<input id=n>" style="width:300px;height:40px"></iframe><div id=h></div>
    <script>h.attachShadow({mode:'open'}).innerHTML='<input id=sh>';n.addEventListener('input',()=>n.setAttribute('value',n.value))</script>` : ''}`);
}

for (const mode of MODES) {
  const h = harnessFor(mode, { suiteName: 'masked reads', serve });

  describe(`masked reads ${mode.name}`, { timeout: 120_000 }, () => {
    const open = async () => {
      const context = await (h.browser() as unknown as Browser).newContext({ viewport: { width: 800, height: 500 } });
      const page = await context.newPage();
      await page.goto(h.origin());
      const cdp: CDPSession = await context.newCDPSession(page);
      await cdp.send('Page.enable');
      const send: CdpSend = (method, params) => cdp.send(method as never, params as never) as Promise<unknown>;
      const heard = new Map<string, (first: unknown, url?: string, isMainFrame?: boolean) => void>();
      let told: (event: null, method: string, params: object) => void = () => undefined;
      const wc = { on: (name: string, fn: never) => { heard.set(name, fn); }, mainFrame: { url: page.url() }, debugger: { on: (_name: string, fn: typeof told) => { told = fn; }, sendCommand: send } } as unknown as WebContents;
      const top = async () => ((await send('Page.getFrameTree')) as { frameTree: { frame: { id: string }; childFrames: Array<{ frame: { id: string } }> } }).frameTree;
      const read = async (expression: string, worlds: FrameWorlds = maskedWorldsOf(wc, send), frame?: string) => {
        const answer = await evaluateInFrame(send, worlds, frame ?? (await top()).frame.id, expression);
        return 'value' in answer ? answer.value : answer;
      };
      const go = (url: string) => { heard.get('did-start-navigation')!({ isMainFrame: true, isSameDocument: false }); heard.get('did-navigate')!(null, url, true); };
      const asks = (reason: string, url: string) => told(null, 'Page.frameRequestedNavigation', { frameId: 'top', reason, url });
      const form = (frameId: string) => told(null, 'Page.frameRequestedNavigation', { frameId, reason: 'formSubmissionPost' });
      return { context, page, wc, send, heard, go, form, asks, top, read };
    };
    const fillAll = async (page: Page) => {
      for (const id of ['n', 'p', 't']) await page.locator(`#${id}`).fill(SECRET);
      await page.locator('#num').fill('424242');
      await page.locator('#s').selectOption('choice-9');
      await page.locator('#e').fill(SECRET);
      await page.locator('#sh').fill(SECRET);
      await page.frameLocator('#f').locator('#n').fill(SECRET);
    };

    it('show a field as filled or empty, by any way a script reads it, and leave the page alone', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const { context, page, wc, read, top, send } = await open();
      try {
        personOpens(wc);
        await fillAll(page);
        personLeaves(wc);
        expect(readsMasked(wc)).toBe(true);
        expect(await read("['n','p','t','num','s','empty'].map((id) => document.getElementById(id).value)")).toEqual([FILLED, FILLED, FILLED, FILLED, FILLED, '']);
        const everything = await read(`(() => { const out = []; const take = (root) => { for (const el of root.querySelectorAll('*')) {
          for (const k of ['value', 'defaultValue', 'textContent', 'innerText', 'innerHTML', 'outerHTML', 'valueAsNumber', 'selectedIndex', 'textLength']) out.push(k + '=' + el[k]);
          for (const a of el.getAttributeNames()) out.push(el.getAttribute(a), el.getAttributeNode(a)?.value);
          for (const o of el.selectedOptions ?? []) out.push(o.value); for (const n of el.childNodes) out.push(n.nodeValue);
          if (el.shadowRoot) take(el.shadowRoot); } }; take(document.body); out.push(document.body.innerText); return out.filter((x) => typeof x === 'string'); })()`) as string[];
        expect(everything.filter((x) => x.includes(SECRET) || x.includes('424242'))).toEqual([]);
        expect(everything.filter((x) => /^selectedIndex=/.test(x) && x !== 'selectedIndex=undefined')).toEqual(['selectedIndex=-1']);
        const snapshot = String(await read(buildDomSnapshotExpression(undefined, {})));
        expect(snapshot).toContain('type=submit');
        const smart = await getSmartSnapshotViaEval(async (script: string) => read(script));
        const listed = JSON.stringify(smart);
        expect(listed).toContain(FILLED);
        expect(listed).toContain('Hello');
        expect(listed).not.toContain(SECRET);
        expect(listed).not.toContain('424242');
        const words = String(await read('document.body.innerText'));
        expect(words).toContain('Hello');
        expect(words).toContain(FILLED);
        expect(snapshot).not.toContain(SECRET);
        expect(snapshot).not.toContain('424242');
        expect(await read("document.getElementById('n').value", undefined, (await top()).childFrames[0].frame.id)).toBe(FILLED);
        // The page's own scripts, and wmux's own checks, read as ever.
        expect(await page.evaluate("document.getElementById('n').value + document.getElementById('e').textContent")).toBe(SECRET + SECRET);
        expect(await read("document.getElementById('n').value", new FrameWorlds(send))).toBe(SECRET);
        // What the agent's own script puts in, it may read back.
        expect(await read("(() => { const e = document.getElementById('empty'); e.value = 'mine'; return e.value; })()")).toBe('mine');
      } finally {
        await context.close();
      }
    });

    it('tells one letter in an editor from the page\'s own words', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const { context, page, wc, read } = await open();
      try {
        personOpens(wc);
        await page.locator('#e').fill('e');
        for (const how of ['innerText', 'textContent']) {
          const words = String(await read(`document.body.${how}`));
          expect(words.split(FILLED).length, how).toBe(2);
          expect(words, how).toContain('Hello');
        }
      } finally {
        await context.close();
      }
    });

    it('tells a list still as the page made it from one with a choice, and no selector tells which', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const { context, page, wc, read } = await open();
      try {
        personOpens(wc);
        await page.locator('#s').evaluate((el) => { el.innerHTML = '<option>Choose a size<option>Ninth'; });
        expect(await read("document.getElementById('s').value")).toBe('');
        await page.locator('#s').selectOption('Ninth');
        expect(await read("document.getElementById('s').value")).toBe(FILLED);
        for (const how of ["document.querySelector('#s option:checked')", "document.querySelectorAll('#s option:\\\\63 hecked')", "document.body.matches(':has(:checked)')", "document.querySelector('input[value^=h]')",
          "document.querySelector('input[/**/value^=h]')", "document.querySelector('option:/**/checked')", "document.querySelector('input[*|value]')", "document.querySelector('[data-value=x]')", "document.querySelector('input:valid')"]) {
          await expect(read(how), how).rejects.toThrow('BROWSER_FIELD_MASKED');
        }
        expect(await page.evaluate("document.querySelector('#s option:checked').textContent")).toBe('Ninth');
      } finally {
        await context.close();
      }
    });

    it('masks an editor in the middle of a line, and a document that is one', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const { context, page, wc, read } = await open();
      try {
        personOpens(wc);
        await page.evaluate("document.body.innerHTML = '<div>Answer: <span contenteditable>Yes</span></div><p>Yes</p>'");
        expect(await read('document.body.innerText')).toBe(`Answer: ${FILLED}Yes`);
        await page.evaluate("document.designMode = 'on'");
        expect(await read('document.body.innerText')).toBe(FILLED);
      } finally {
        await context.close();
      }
    });

    it('ends with a document the person never had, and is there again when one of theirs comes back', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const { context, wc, go, heard } = await open();
      try {
        expect(readsMasked(wc)).toBe(false);
        personOpens(wc);
        go('https://a.example/pay?step=1');
        personLeaves(wc);
        expect(readsMasked(wc)).toBe(true);
        heard.get('did-navigate-in-page')!(null, 'https://a.example/pay/done', true);
        go('https://a.example/other');
        expect(readsMasked(wc)).toBe(false);
        for (const back of ['https://a.example/pay?step=2', 'https://a.example/pay/done']) {
          go(back);
          expect(readsMasked(wc), back).toBe(true);
          go('https://a.example/other');
        }
      } finally {
        await context.close();
      }
    });

    it('goes on where the page itself leads on its own site; a link or an address someone opens ends it', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const { context, wc, go, asks } = await open();
      const at = new URL(wc.mainFrame.url).origin;
      try {
        for (const [reason, to, masked] of [['scriptInitiated', `${at}/review`, true], ['metaTagRefresh', `${at}/r2`, true], ['reload', `${at}/r3`, true],
          ['scriptInitiated', 'https://elsewhere.example/', false], ['anchorClick', `${at}/news`, false], ['', `${at}/opened`, false]] as const) {
          personOpens(wc);
          personLeaves(wc);
          if (reason) asks(reason, to);
          go(to);
          expect(readsMasked(wc), `${reason} ${to}`).toBe(masked);
        }
      } finally {
        await context.close();
      }
    });

    it('goes on where a form leads, and where the person was already going when they gave the page back', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const { context, wc, go, heard, form } = await open();
      try {
        personOpens(wc);
        personLeaves(wc);
        form('some frame');
        go('https://a.example/signup/submit');
        expect(readsMasked(wc)).toBe(true);
        go('https://a.example/news');
        expect(readsMasked(wc)).toBe(false);
        // A form on a page that was never theirs is the bot's own.
        form('some frame');
        go('https://a.example/found');
        expect(readsMasked(wc)).toBe(false);
        personOpens(wc);
        heard.get('did-start-navigation')!({ isMainFrame: true, isSameDocument: false });
        personLeaves(wc);
        heard.get('did-navigate')!(null, 'https://a.example/welcome', true);
        expect(readsMasked(wc)).toBe(true);
      } finally {
        await context.close();
      }
    });
  });
}
