// @vitest-environment jsdom
// What the DOM listing (browser_snapshot without an accessibility tree, and
// browser_smart_snapshot on the same route) says about controls: their labels,
// an open list's items, what is not shown, and what did not fit.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDomSnapshotExpression, clearElementCache, getSmartSnapshotViaEval, LISTED_ELEMENT_CAP, readDomSnapshotPayload, resolveSmartRefLocator } from '../dom-intelligence';
import { clearRefDescriptors, nextRefFor, priorRefDescriptors, recordRefGeneration } from '../refDescriptors';
import { queryPattern } from '../queryPattern';

const evaluate = (expr: string) => (0, eval)(expr);
const list = (opts?: Parameters<typeof buildDomSnapshotExpression>[1], root?: string) => evaluate(buildDomSnapshotExpression(root, opts)) as string;
const smart = () => getSmartSnapshotViaEval(async (e) => evaluate(e));

/** jsdom has no layout: an element is hidden by a `data-hidden` ancestor, and
 *  only invisible (its place kept) by a `data-invisible` one. */
function withLayout(on = true) {
  vi.spyOn(document.documentElement, 'getClientRects').mockReturnValue((on ? [{}] : []) as never);
}

beforeEach(() => {
  clearRefDescriptors();
  document.title = 'Page';
  document.body.innerHTML = '';
  (Element.prototype as unknown as { checkVisibility: unknown }).checkVisibility = function (this: Element, o?: { visibilityProperty?: boolean }) {
    return !this.closest('[data-hidden]') && !(o?.visibilityProperty && this.closest('[data-invisible]')) && getComputedStyle(this).display !== 'contents';
  };
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) { return (this.closest('[data-hidden]') ? [] : [{}]) as never; });
  withLayout();
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (Element.prototype as unknown as { checkVisibility?: unknown }).checkVisibility;
});

describe('labels', () => {
  it('tells two radios of one name apart, whichever way the page labels them', async () => {
    document.body.innerHTML = `
      <label><input type="radio" name="size"> Small</label>
      <input type="radio" name="size" id="m"><label for="m">Medium\n size</label>
      <span id="l">Large</span><input type="checkbox" name="size" aria-labelledby="l">
      <label>Colour <select name="c"><option>Red</option><option>Blue</option></select></label>`;
    const out = list();
    expect(out).toContain('input[type=radio] name="size" label="Small"');
    expect(out).toContain('input[type=radio] name="size" label="Medium size"');
    expect(out).toContain('input[type=checkbox] name="size" label="Large"');
    // The control's own text is not taken for its label, and is still listed.
    expect(out).toContain('select name="c" "RedBlue" label="Colour"');
    expect((await smart()).elements.map((e) => e.name)).toEqual(['Small', 'Medium size', 'Large', 'Colour']);
  });

  it('a button that names itself in its label keeps its own name', async () => {
    document.body.innerHTML = '<h2 id="h">Report</h2><button id="d" aria-labelledby="d h">Delete</button><button id="s" aria-labelledby="s h">Share</button>';
    expect((await smart()).elements.map((e) => e.name)).toEqual(['Delete Report', 'Share Report']);
  });

  it('says nothing twice', () => {
    document.body.innerHTML = '<label for="a">Name</label><input id="a" aria-label="Name"><button>Go</button>';
    expect(list()).not.toContain('label=');
  });
});

describe('what is not shown', () => {
  const page = '<div data-hidden><input name="behind"><a href="/x">Menu item</a><input type="file" name="up"><select name="s"></select></div><button>Search</button>';

  it('is left out, but for what works hidden, and that is marked', async () => {
    document.body.innerHTML = page;
    const out = list();
    expect(out).not.toContain('behind');
    expect(out).not.toContain('Menu item');
    expect(out).toContain('input[type=file] name="up" [hidden]');
    expect(out).toContain('select name="s" [hidden]');
    expect(out).toContain('button "Search"');
    const { elements } = await smart();
    expect(elements.map((e) => [e.name, e.description])).toEqual([['up', 'hidden'], ['s', 'hidden'], ['Search', undefined]]);
  });

  it('a button that keeps its place may show under the pointer: listed as hidden, a field or menu item is not', () => {
    document.body.innerHTML = '<div data-invisible><button>Delete</button><input name="typed"><div role="menuitem">Copy</div></div>';
    const out = list();
    expect(out).toContain('button "Delete" [hidden]');
    expect(out).not.toContain('typed');
    expect(out).not.toContain('Copy');
  });

  it('a hidden checkbox is listed by its shown label, which takes the number', async () => {
    document.body.innerHTML = '<input type="checkbox" id="a" name="terms" data-hidden><label for="a">I agree</label><input type="radio" name="lost" data-hidden>';
    const out = list();
    expect(out).toContain('[ref=0] input[type=checkbox] name="terms" label="I agree" [by its label]');
    expect(out).not.toContain('lost');
    expect(document.querySelector('[data-wmux-ref="0"]')?.tagName).toBe('LABEL');
    const { elements } = await smart();
    expect(elements).toMatchObject([{ role: 'checkbox', name: 'I agree', description: 'by its label' }]);
    expect(document.querySelector(elements[0].locator as string)?.tagName).toBe('LABEL');
  });

  it('a link without a box of its own is shown when its content is', () => {
    document.body.innerHTML = '<a href="/card" style="display:contents"><b>Card</b></a>';
    const rects = vi.fn(() => [{}]);
    (Range.prototype as unknown as { getClientRects: unknown }).getClientRects = rects;
    try {
      expect(list()).toMatch(/a "Card" -> \/card$/m);
      rects.mockReturnValue([]);
      expect(list()).not.toContain('Card');
    } finally {
      delete (Range.prototype as unknown as { getClientRects?: unknown }).getClientRects;
    }
  });

  it('a closed disclosure is listed, so it can be opened', () => {
    document.body.innerHTML = '<details><summary>More</summary><div data-hidden><button>Inside</button></div></details>';
    const out = list();
    expect(out).toContain('summary "More"');
    expect(out).not.toContain('Inside');
  });

  it('is all listed when the document has no layout, or the browser cannot tell', () => {
    document.body.innerHTML = page;
    withLayout(false);
    expect(list()).toContain('behind');
    withLayout();
    delete (Element.prototype as unknown as { checkVisibility?: unknown }).checkVisibility;
    expect(list()).toContain('behind');
  });
});

describe('an open list, and the cap', () => {
  const links = (n: number) => Array.from({ length: n }, (_, i) => `<a href="/${i}">Link ${i}</a>`).join('');

  it('lists an open dropdown\'s choices, and a closed one\'s not', async () => {
    document.body.innerHTML = '<input role="combobox"><div role="listbox"><div role="option">Orange</div></div><div role="listbox" data-hidden><div role="option">Shut</div></div><div role="menuitem">Bold</div>';
    const out = list();
    expect(out).toContain('div[role=option] "Orange"');
    expect(out).toContain('div[role=menuitem] "Bold"');
    expect(out).not.toContain('Shut');
    expect((await smart()).elements.map((e) => e.name)).toEqual(['', 'Orange', 'Bold']);
  });

  it('keeps an open list at the end of a long page, and says how much did not fit', async () => {
    document.body.innerHTML = `${links(150)}<div role="option">Orange</div><div role="option">Green</div>`;
    const out = list();
    expect(out.match(/\[ref=/g)).toHaveLength(LISTED_ELEMENT_CAP);
    expect(out).toContain('"Orange"');
    expect(out).toContain('"Green"');
    expect(out).toContain('"Link 97"');
    expect(out).not.toContain('"Link 98"');
    expect(out).toContain('(+52 more elements not listed');
    expect((await smart()).omitted).toBe(52);
  });

  it('a list of its own cannot push the rest of the page out', () => {
    document.body.innerHTML = links(60) + Array.from({ length: 300 }, (_, i) => `<div role="option">Country ${i}</div>`).join('');
    const out = list();
    expect(out).toContain('"Link 49"');
    expect(out).toContain('"Country 49"');
  });

  it('a long list ahead of the page leaves room for the page', () => {
    document.body.innerHTML = Array.from({ length: 300 }, (_, i) => `<div role="option">Country ${i}</div>`).join('') + links(30);
    const out = list();
    expect(out.match(/\[ref=/g)).toHaveLength(LISTED_ELEMENT_CAP);
    expect(out).toContain('"Link 29"');
    expect(out).toContain('"Country 69"');
    expect(out).not.toContain('"Country 70"');
  });

  it('says nothing about a cut when everything fits', async () => {
    document.body.innerHTML = links(LISTED_ELEMENT_CAP);
    expect(list()).not.toContain('not listed');
    expect(await smart()).not.toHaveProperty('omitted');
  });
});

describe('q', () => {
  const page = `<h2>Files</h2><h2>Other</h2>${Array.from({ length: 200 }, (_, i) => `<a href="/${i}">Link ${i}</a>`).join('')}<a href="#fs.readFile">Reading</a><label><input type="radio"> Medium</label>`;

  it('looks past the cap, in text, address and label, and at the headings', () => {
    document.body.innerHTML = page;
    const byHref = list({ q: 'READFILE' });
    expect(byHref.match(/\[ref=/g)).toHaveLength(1);
    expect(byHref).toContain('"Reading" -> #fs.readFile');
    expect(list({ q: 'medium' })).toContain('label="Medium"');
    const heading = list({ q: 'files' });
    expect(heading).toContain('H2: Files');
    expect(heading).not.toContain('H2: Other');
  });

  it('matches the element\'s own words, whole, not the way a line is written', () => {
    document.body.innerHTML = `<input name="first" placeholder="Given"><a href="https://docs.example/${'x'.repeat(80)}#fs.readFile">Read</a>`;
    for (const q of ['name=', 'placeholder', '->', 'ref']) expect(list({ q }), q).toContain('(no element matches q)');
    expect(list({ q: 'fs.readFile' })).toContain('a "Read"');
    expect(list({ q: 'given' })).toContain('name="first"');
  });

  it('says so in a frame as well, which is then not read as empty', () => {
    document.body.innerHTML = '<input name="card">';
    expect(list({ q: 'coupon', frame: { seed: 5 } })).toBe('  (no element matches q)');
  });

  it('reads a pattern that repeats alternatives as plain text, and says so', () => {
    for (const q of ['/(\\w|\\d)+!/', '/(a+)+/', '/(\\w?\\w)+!/', '/((?:ab)?c)+/']) expect(queryPattern(q)).toMatchObject({ literal: q.toLowerCase(), note: expect.stringContaining('read as literal text') });
    for (const q of ['/(a|b)c?/', '/(?:ab)+c/', '/(\\?x)+/', '/([+|?]x)+/']) expect(queryPattern(q).regex, q).toBeDefined();
  });

  it('takes a pattern, and says when nothing matches', () => {
    document.body.innerHTML = page;
    expect(list({ q: '/link 19\\d\\b/i' }).match(/\[ref=/g)).toHaveLength(10);
    expect(list({ q: 'nowhere' })).toContain('(no element matches q)');
  });
});

describe('an element keeps its number whatever else is left out', () => {
  const KEY = 'listing-test';
  const step = (q?: string) => {
    const payload = readDomSnapshotPayload(evaluate(buildDomSnapshotExpression(undefined, {
      ...(q && { q }), withEntries: true, stable: { prior: priorRefDescriptors(KEY, 0), nextRef: nextRefFor(KEY, 0) },
    })));
    if (payload.entries.length > 0) recordRefGeneration(KEY, 0, payload.entries);
  };
  const refOf = (id: string) => document.getElementById(id)?.getAttribute('data-wmux-ref') ?? null;
  const radios = '<input type="radio" name="size" id="s"><label for="s">Small</label><input type="radio" name="size" id="m"><label for="m">Medium</label>';

  it('filtered, and back', () => {
    document.body.innerHTML = radios;
    step();
    expect([refOf('s'), refOf('m')]).toEqual(['0', '1']);
    step('medium');
    expect([refOf('s'), refOf('m')]).toEqual([null, '1']);
    step();
    expect([refOf('s'), refOf('m')]).toEqual(['0', '1']);
  });

  it('never takes the number of a twin that is still on the page', () => {
    document.body.innerHTML = radios;
    step('small');
    expect(refOf('s')).toBe('0');
    step('medium');
    expect(refOf('m')).toBe('1');
  });

  it('when a menu with the same words opens above it, in both listings', async () => {
    document.body.innerHTML = '<div data-hidden id="menu"><button id="in">Edit</button></div><button id="out">Edit</button>';
    step();
    const smartOf = async () => { await smart(); return document.getElementById('out')?.getAttribute('data-wmux-smart-ref'); };
    const before = [refOf('out'), await smartOf()];
    document.getElementById('menu')?.removeAttribute('data-hidden');
    step();
    expect([refOf('out'), await smartOf()]).toEqual(before);
    expect(refOf('in')).not.toBe(before[0]);
  });
});

describe('a number the latest listing does not hold', () => {
  const EDITS = '<div id="menu"><button id="in">Edit</button></div><button id="out">Edit</button><button id="one">Save</button>';
  // The page a click resolves on: its count is the document's own.
  const page = { url: () => 'https://p.test/', locator: (sel: string) => ({ sel, count: async () => document.querySelectorAll(sel).length }) } as never;

  it('is not taken for its look-alike when its element is only hidden', async () => {
    clearElementCache();
    document.body.innerHTML = EDITS;
    const held = (await smart()).elements[0];
    expect(held.name).toBe('Edit');
    document.getElementById('menu')?.setAttribute('data-hidden', '');
    expect((await smart()).elements.filter((e) => e.name === 'Edit')).toHaveLength(1);
    await expect(resolveSmartRefLocator(page, held.ref)).rejects.toThrow(/stale|not found/);
  });
});

describe('a pattern stopped half way', () => {
  it('leaves the numbers of the listing before it in place', () => {
    document.body.innerHTML = '<h2>Files</h2><button id="a">One</button><button id="b">Two</button>';
    list();
    const refs = () => ['a', 'b'].map((id) => document.getElementById(id)?.getAttribute('data-wmux-ref'));
    expect(refs()).toEqual(['0', '1']);
    for (const stopAt of ['Two', 'Files']) {
      const real = RegExp.prototype.test;
      const spy = vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (this: RegExp, t: string) {
        if (this.source === 'T|F' && t.includes(stopAt)) throw new Error('Execution was terminated');
        return real.call(this, t);
      });
      expect(() => list({ q: '/T|F/' })).toThrow('terminated');
      spy.mockRestore();
      expect(refs(), stopAt).toEqual(['0', '1']);
    }
  });
});
