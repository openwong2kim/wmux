import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  HOVER_PROBE_LIMITS,
  collectHoverTriggers,
  formatHoverItems,
  probeHoverSurfaces,
  type HoverCandidate,
} from '../hoverSurfaces';
import { generateSnapshot } from '../snapshot';
import { MODES, harnessFor } from '../../../test-utils/realBrowserHarness';

// ---------------------------------------------------------------------------
// Phase 1 and phase 2 against REAL Chrome.
//
// Everything else about this feature is pinned against stubs: jsdom for the
// in-page rules (no layout, so every geometry veto is faked) and a recording
// fake for the CDP lane (no renderer, so no `:hover` ever actually fires). Both
// were green while the live behaviour was wrong in three separate ways — a nav
// whose every item got marked, a marker on a line with no ref, and a probe that
// reported nothing on a page whose menus opened fine (dogfood, 2026-09-18). A
// hover is a layout-and-cascade effect; the only honest test of one runs in a
// browser.
//
// Skipped, not failed, where Chrome is absent: this is the runtime suite, and it
// must stay runnable on a machine without a browser installed.
// ---------------------------------------------------------------------------

/** The page under test: the two shapes a hover menu comes in. */
const FIXTURE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>hover fixture</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 24px; }
  nav > ul { display: flex; gap: 24px; list-style: none; padding: 0; }
  nav li { position: relative; }
  /* Phase-1 detectable: a :hover rule revealing a DIFFERENT element. */
  nav li > ul.sub { display: none; position: absolute; top: 100%; left: 0; background: #fff;
                    border: 1px solid #999; padding: 8px; list-style: none; min-width: 160px; }
  nav li:hover > ul.sub { display: block; }
  .menu-btn { cursor: pointer; }
  #jsmenu { display: none; border: 1px solid #999; padding: 8px; }
  #jsmenu.open { display: block; }
  .spinner { width: 24px; height: 24px; border: 3px solid #ccc; border-top-color: #333;
             border-radius: 50%; animation: spin 1s linear infinite; display: inline-block; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .fader { opacity: 0; transition: opacity 6s linear; }
  .fader.on { opacity: 1; }
</style></head>
<body>
<h1>Dogfood fixture</h1>
<nav aria-label="Main"><ul>
  <li><a href="#products" id="nav-products">Products</a>
    <ul class="sub">
      <li><a href="#shoes">Shoes</a></li>
      <li><a href="#bags">Bags</a></li>
      <li><a href="#hats">Hats</a></li>
    </ul></li>
  <li><a href="#about" id="nav-about">About</a></li>
  <li><a href="#contact" id="nav-contact">Contact</a></li>
</ul></nav>
<!-- Phase-1 detectable via aria-haspopup; revealed by JS, as a SIBLING. -->
<button class="menu-btn" id="avatar" aria-haspopup="menu" aria-expanded="false">Account</button>
<div id="jsmenu" role="menu">
  <a role="menuitem" href="#profile">Profile</a>
  <a role="menuitem" href="#settings">Settings</a>
  <a role="menuitem" href="#logout">Log out</a>
</div>
<p><input id="name" placeholder="your name"><button id="disabled" disabled>Disabled</button></p>
<!-- A spinner and a slow fade, so the compositor is never idle. -->
<span class="spinner" aria-label="loading"></span>
<p class="fader" id="fader">This paragraph fades in over 6 seconds.</p>
<ul id="long"></ul>
<script>
  // 1500 links: the shipped dogfood page's shape, and the reason the probe's
  // per-element sweeps and per-move round trips have to stay bounded.
  const long = document.getElementById('long');
  for (let i = 1; i <= 1500; i++) {
    const li = document.createElement('li');
    const link = document.createElement('a');
    link.href = '#item-' + i;
    link.textContent = 'List item number ' + i + ' with a long enough label to cost bytes';
    li.appendChild(link);
    long.appendChild(li);
  }
  setTimeout(() => document.getElementById('fader').classList.add('on'), 500);
  const avatar = document.getElementById('avatar');
  const jsmenu = document.getElementById('jsmenu');
  avatar.addEventListener('mouseenter', () => {
    jsmenu.classList.add('open');
    avatar.setAttribute('aria-expanded', 'true');
  });
  avatar.addEventListener('mouseleave', () => {
    jsmenu.classList.remove('open');
    avatar.setAttribute('aria-expanded', 'false');
  });
</script>
</body></html>`;

interface CdpSession {
  send: (method: string, params?: unknown) => Promise<unknown>;
}

interface Snap {
  /** Why phase 1 found what it found — a zero is never unexplained. */
  note: string;
  /** Close the page this scan ran on. */
  close: () => Promise<void>;
  /** backendNodeId -> `tag#id`, so an assertion can name what was marked. */
  label: Map<number, string>;
  candidates: HoverCandidate[];
  release: () => Promise<void>;
  client: CdpSession;
  url: () => string;
}

/** Every request gets the fixture page. */
function serveFixture(_req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(FIXTURE);
}

for (const mode of MODES) {
  const h = harnessFor(mode, { suiteName: 'hoverSurfaces.chrome', serve: serveFixture });

  /** Open the fixture, run phase 1, and resolve every mark to a readable label. */
  const openAndScan = async (): Promise<Snap> => {
    const page = (await h.browser().newPage()) as {
      goto: (u: string, o?: unknown) => Promise<unknown>;
      url: () => string;
      close: () => Promise<void>;
      context: () => { newCDPSession: (p: unknown) => Promise<CdpSession> };
    };
    await page.goto(h.origin(), { waitUntil: 'load' });
    const client = await page.context().newCDPSession(page);
    await client.send('DOM.enable');

    const collection = await collectHoverTriggers(client);
    const label = new Map<number, string>();
    for (const candidate of collection.candidates) {
      if (candidate.backendNodeId === undefined) continue;
      const described = (await client.send('DOM.describeNode', {
        objectId: candidate.anchorObjectId,
      })) as { node?: { nodeName?: string; attributes?: string[] } };
      const attrs = described.node?.attributes ?? [];
      let id = '';
      for (let i = 0; i < attrs.length; i += 2) if (attrs[i] === 'id') id = attrs[i + 1];
      label.set(
        candidate.backendNodeId,
        `${String(described.node?.nodeName ?? '?').toLowerCase()}${id ? `#${id}` : ''}`,
      );
    }
    return {
      note: collection.note,
      label,
      candidates: collection.candidates,
      release: collection.release,
      client,
      url: () => page.url(),
      // Every test gets a fresh page and must give it back: this fixture carries
      // 1500 links and a running animation, and leaving four of them open turned a
      // 600 ms headed test into a 32 s one.
      close: () => page.close().catch(() => undefined),
    };
  };

  /**
   * Before a probe, move the pointer until the browser takes input at its
   * steady pace: two moves in a row, each acknowledged by Chrome and seen by
   * the page's own `mousemove` listener within STEADY_INPUT_MS.
   *
   * A fresh Chrome on the Windows runner is slow to take its first input. In
   * this test's own slot (the first Chrome of the runtime suite) the first
   * `mouseMoved` took 0.6-1.4 s and every later one ~16 ms (six instrumented
   * runs, 2026-12-21), and main runs of this test took up to 16 s longer than
   * the tests after it. Paying for ONE acknowledged move first (#3853) did not
   * cover the long tail: on 2026-12-19 the probe after it still went 30 s with
   * no move answered (`probed=2, unanswered=2, revealed=[]`), and its retry,
   * on a new page in the same browser, took 11 s where the steady state is
   * 0.5 s. The slow spell outlasted the first acknowledgement and was still
   * going ~40 s later, so the probe started inside it. Waiting for the steady
   * pace, rather than for one answer, starts the probe after the spell.
   *
   * The moves stay on the body's margin, where no element opens anything, and
   * end on the point the probe starts from. Unbounded on purpose: a browser
   * that never takes input at its steady pace fails on the test's timeout,
   * and `signal` (the test's own) ends the loop then, so the caller's cleanup
   * still runs.
   */
  const STEADY_INPUT_MS = 200;
  const deliverFirstInput = async (snap: Snap, signal: AbortSignal): Promise<void> => {
    let steady = 0;
    for (let i = 0; steady < 2; i++) {
      signal.throwIfAborted();
      const at = i % 2 === 0 ? 21 : 20;
      const started = Date.now();
      await snap.client.send('Runtime.evaluate', {
        expression: "window.__hoverTestMove = new Promise((r) => addEventListener('mousemove', () => r(true), { once: true })); 0",
      });
      await snap.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at, y: at });
      const seen = (await snap.client.send('Runtime.evaluate', {
        expression: `Promise.race([window.__hoverTestMove, new Promise((r) => setTimeout(() => r(false), ${STEADY_INPUT_MS}))])`,
        awaitPromise: true,
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      steady = seen.result?.value === true && Date.now() - started < STEADY_INPUT_MS ? steady + 1 : 0;
    }
    // Back to the probe's start point if the last steady move was elsewhere.
    await snap.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 20, y: 20 });
  };

  describe(`phase 1 against real Chrome (${mode.name})`, () => {
    it('marks only the nav item that has a submenu, on its link', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const snap = await openAndScan();
      try {
        const marked = [...snap.label.values()].sort();
        // Every assertion below carries what the browser actually did: a CI
        // failure that only says "expected [] to include …" cannot tell a page
        // with no hover menus from a scan that timed out or threw, and that is
        // exactly the question an ubuntu Baseline failure left open.
        const seen = `scan note=${snap.note}, marked=${JSON.stringify(marked)}, scores=${JSON.stringify(
          snap.candidates.map((c) => c.score),
        )}`;
        // The live defect was all three `li` marked, on the listitem line.
        expect(marked, seen).toContain('a#nav-products');
        expect(marked, seen).not.toContain('a#nav-about');
        expect(marked, seen).not.toContain('a#nav-contact');
        // Nothing is marked on the `li` itself: `a#…` means the anchor won.
        expect(marked.every((m) => !m.startsWith('li')), seen).toBe(true);
      } finally {
        await snap.release();
        await snap.close();
      }
    }, 60_000);

    it('marks the aria-haspopup button, and no form field', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const snap = await openAndScan();
      try {
        const marked = [...snap.label.values()];
        expect(marked).toContain('button#avatar');
        expect(marked).not.toContain('input#name');
        expect(marked).not.toContain('button#disabled');
      } finally {
        await snap.release();
        await snap.close();
      }
    }, 60_000);
  });

  describe(`phase 2 against real Chrome (${mode.name})`, () => {
    it('lists a CSS-revealed submenu and a JS-revealed sibling menu', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const snap = await openAndScan();
      try {
        await deliverFirstInput(snap, ctx.signal);
        let pointer = { x: 20, y: 20 };
        const outcome = await probeHoverSurfaces(snap.client, snap.candidates, {
          currentUrl: () => snap.url(),
          pointerStart: pointer,
          onPointerMoved: (point) => {
            pointer = point;
          },
          // This test is about WHAT the probe finds, so it buys time rather
          // than inheriting the shipped latency promise. TOTAL_BUDGET_MS is
          // tuned for a warm interactive machine; on a contended CI runner the
          // per-trigger slice goes to the approach, `waitUntil` collapses onto
          // it, and every trigger comes back unanswered — the degradation this
          // module is designed to do and to report, read here as a correctness
          // failure. Reproduced exactly by squeezing the budget to 600 ms
          // locally: `probed=2, unanswered=2, revealed=[]`, the same line CI
          // printed on #1423 and #1427. That the probe HOLDS the shipped
          // budget is pinned by the virtual clock in hoverSurfaces.probe.test.ts.
          budgetMs: 30_000,
        });
        expect(outcome.cancelled).toBe(false);

        const lines = new Map<string, string>();
        for (const [backendNodeId, mark] of outcome.revealed) {
          lines.set(snap.label.get(backendNodeId) ?? String(backendNodeId), formatHoverItems(mark));
        }
        // Printed so the run itself is the evidence for the dogfood report.
        // eslint-disable-next-line no-console
        console.log(`[real-chrome ${mode.name} probe]`, JSON.stringify([...lines], null, 2));

        // The CSS case, and the exact shape it failed on live: the rule is
        // `nav li:hover > ul.sub`, so the hovered element is the `li` while the
        // marker — and the hover point — sit on the LINK inside it, and the
        // submenu is the link's SIBLING, not its descendant. Hovering the link
        // puts the `li` in `:hover`, and the reveal watch is scoped from the `li`.
        const seen =
          `scan note=${snap.note}, probed=${outcome.probed}, unanswered=${outcome.unanswered}, ` +
          `revealed=${JSON.stringify([...lines])}`;

        // Whatever it DID list has to be right, in every mode: a wrong menu
        // under a trigger's name is the failure this feature must never have.
        for (const [who, line] of lines) {
          if (who === 'a#nav-products') {
            expect(line, seen).toBe(' [hover first: Shoes | Bags | Hats]');
          } else if (who === 'button#avatar') {
            expect(line, seen).toBe(' [hover first: Profile | Settings | Log out]');
          } else {
            throw new Error(`listed a menu for something with no menu: ${who} — ${seen}`);
          }
        }
        // Neither plain nav link opened anything, so neither earns a line.
        expect(lines.has('a#nav-about'), seen).toBe(false);
        expect(lines.has('a#nav-contact'), seen).toBe(false);
        // And every marked trigger is accounted for — listed, or reported as
        // unanswered. Nothing is silently bare.
        expect(lines.size + outcome.unanswered, seen).toBe(
          snap.candidates.filter((c) => c.backendNodeId !== undefined).length,
        );

        if (mode.headless) {
          // Headless is deterministic enough to require both menus. The CSS case
          // is the exact shape that failed live: the rule is
          // `nav li:hover > ul.sub`, so the hovered element is the `li` while the
          // marker — and the hover point — sit on the LINK inside it, and the
          // submenu is the link's SIBLING, not its descendant.
          expect(lines.get('a#nav-products'), seen).toBe(' [hover first: Shoes | Bags | Hats]');
          // The JS case: the revealed menu is a SIBLING of the button, so a
          // trigger-descendants-only watch saw nothing.
          expect(lines.get('button#avatar'), seen).toBe(
            ' [hover first: Profile | Settings | Log out]',
          );
          expect(outcome.unanswered, seen).toBe(0);
        }
        // Headed is NOT asserted to list any particular menu, and that is a
        // finding, not a convenience. Measured on this page in a headed window
        // that is not the focused one (Chrome 153): one trigger's `before` forces
        // the layout a throttled compositor has not done — ~1.0 s — and each
        // `Input.dispatchMouseEvent` is ~107 ms against ~30 ms headless, so a run
        // that answers both menus and a run that answers neither both happened
        // inside the shipped 5 s ceiling. The budget above is generous enough
        // that headless now answers on any runner, but headed stays unasserted
        // because background throttling has no upper bound to buy past: how
        // hard a hidden window is throttled is the compositor's call, not a
        // number this test can raise. Nothing in this module can make a
        // throttled renderer fast, so the probe is best-effort THERE and the
        // contract it does keep is the one asserted above for every mode: it is
        // bounded, what it lists is correct, and what it could not reach is
        // reported (`unanswered`, rendered as the `hover probe:` note) instead of
        // left as a bare marked line the agent would read as an empty menu.
      } finally {
        await snap.release();
        await snap.close();
      }
    }, 120_000);

    it('closes both surfaces again, so no line says "stays open"', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const snap = await openAndScan();
      try {
        await deliverFirstInput(snap, ctx.signal);
        let pointer = { x: 20, y: 20 };
        const outcome = await probeHoverSurfaces(snap.client, snap.candidates, {
          currentUrl: () => snap.url(),
          pointerStart: pointer,
          onPointerMoved: (point) => {
            pointer = point;
          },
        });
        for (const mark of outcome.revealed.values()) expect(mark.staysOpen).toBe(false);

        // And the page really is back as it was: the JS menu is closed and the
        // button's aria-expanded is false again.
        const after = (await snap.client.send('Runtime.evaluate', {
          expression:
            "[document.getElementById('jsmenu').classList.contains('open')," +
            "document.getElementById('avatar').getAttribute('aria-expanded')].join(',')",
          returnByValue: true,
        })) as { result?: { value?: unknown } };
        expect(after.result?.value).toBe('false,false');
      } finally {
        await snap.release();
        await snap.close();
      }
    }, 120_000);

    it('produces the whole snapshot the agent reads, marks and items included', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const page = (await h.browser().newPage()) as {
        goto: (u: string, o?: unknown) => Promise<unknown>;
        close: () => Promise<void>;
      };
      try {
        await page.goto(h.origin(), { waitUntil: 'load' });

        const plain = await generateSnapshot(page as never, { format: 'ai' });
        // eslint-disable-next-line no-console
        console.log(`[real-chrome ${mode.name} snapshot]\n` + plain);

        // Defect 3: a leading note, so windowing a long page cannot lose it.
        expect(plain.split('\n')[0]).toBe(
          'hover menus: 2 triggers marked has-submenu; pass probeHover:true to list their items',
        );
        // Defects 1 and 2: the marker is on the ref-bearing link of the ONE nav
        // item that has a submenu, and on the account button.
        const marked = plain
          .split('\n')
          .filter((l) => l.includes('has-submenu') && l.trimStart().startsWith('-'));
        expect(marked.length).toBe(2);
        expect(marked.some((l) => /link "Products" ref="\d+" has-submenu/.test(l))).toBe(true);
        expect(marked.some((l) => /button "Account".*has-submenu/.test(l))).toBe(true);
        expect(plain).toMatch(/- link "About" ref="\d+"$/m);
        expect(plain).toMatch(/- link "Contact" ref="\d+"$/m);
        // And never a form field.
        expect(plain).not.toMatch(/textbox.*has-submenu/);

        const probed = await generateSnapshot(page as never, { format: 'ai', probeHover: true });
        // eslint-disable-next-line no-console
        console.log(`[real-chrome ${mode.name} snapshot probeHover:true]\n` + probed);

        expect(probed).not.toContain('stays open');
        // The offer is not repeated once the items are on the lines themselves.
        expect(probed).not.toContain('hover menus:');
        if (mode.headless) {
          expect(probed).toContain('[hover first: Shoes | Bags | Hats]');
          expect(probed).toContain('[hover first: Profile | Settings | Log out]');
          expect(probed).not.toContain('hover probe:');
        } else {
          // Headed: whatever it could not reach is said out loud rather than left
          // as a bare marked line the agent would read as an empty menu. WHICH
          // menus it reaches is not guaranteed here — see the note above.
          const bare = probed.split('\n').filter((l) => /has-submenu$/.test(l)).length;
          if (bare > 0) expect(probed).toContain('hover probe: no items for');
        }
      } finally {
        await page.close().catch(() => undefined);
      }
    }, 120_000);

    it('[CRITICAL] spends no more wall clock than the tool description promises', async (ctx) => {
      if (h.skipUnless(ctx)) return;
      const snap = await openAndScan();
      try {
        await deliverFirstInput(snap, ctx.signal);
        const started = Date.now();
        const outcome = await probeHoverSurfaces(snap.client, snap.candidates, {
          currentUrl: () => snap.url(),
          pointerStart: { x: 20, y: 20 },
          onPointerMoved: () => undefined,
        });
        const span = Date.now() - started;
        // eslint-disable-next-line no-console
        console.log(`[real-chrome ${mode.name} probe span] ${span} ms for ${outcome.probed} trigger(s)`);

        // The promise in browser_snapshot's description, and the ceiling the code
        // now actually enforces: TOTAL_BUDGET_MS + RESTORE_GRACE_MS. Measured live
        // at 5.2 s before the restore and close checks were folded into it.
        const ceiling =
          HOVER_PROBE_LIMITS.TOTAL_BUDGET_MS + HOVER_PROBE_LIMITS.RESTORE_GRACE_MS;
        expect(ceiling).toBeLessThanOrEqual(5000);
        // One CDP round trip of slack past the ceiling: the race is checked
        // between calls, so the call in flight when the budget runs out still has
        // to come back.
        expect(span, `span ${span} ms, probed ${outcome.probed}`).toBeLessThan(ceiling + 500);
        // At least one trigger got hovered in either mode, and headless gets
        // through both: a budget kept by starving every trigger is not a budget
        // kept, it is the feature switched off.
        expect(outcome.probed).toBeGreaterThanOrEqual(1);
        if (mode.headless) expect(outcome.revealed.size).toBe(2);
      } finally {
        await snap.release();
        await snap.close();
      }
    }, 120_000);
  });
}
