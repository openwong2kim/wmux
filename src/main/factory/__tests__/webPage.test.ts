import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createGunzip, gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { WEB_PAGE_LIMITS, fetchWebPage, readHtml, webAddress, type WebPageDeps } from '../webPage';

const Gunzip = createGunzip().constructor as unknown as { prototype: { destroy: () => unknown } };
type Reply = { status?: number; headers?: Record<string, string>; body?: string | Buffer };
/** A site: the request asks its own lookup (the pinned one) and "connects" to
 *  what that gives; a refused lookup fails the request as a socket would. */
function site(replies: Record<string, Reply>, names: Record<string, string[] | string[][]>) {
  const connected: string[] = [];
  const asked: string[] = [];
  const resolve = vi.fn(async (host: string) => {
    const a = names[host] ?? ['93.184.216.34'];
    const now = Array.isArray(a[0]) ? ((a as string[][]).length > 1 ? (a as string[][]).shift()! : (a as string[][])[0]) : (a as string[]);
    return now.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  });
  const request = vi.fn((url: string, opts: { lookup: (h: string, o: object, cb: (e: Error | null, a: unknown) => void) => void }, answer: (r: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), { end: () => undefined });
    asked.push(url);
    opts.lookup(new URL(url).hostname, { all: true }, (err, a) => {
      if (err) { req.emit('error', err); return; }
      connected.push((a as { address: string }[])[0].address);
      const r = replies[url] ?? { status: 404 };
      const res = Object.assign(new PassThrough(), { statusCode: r.status ?? 200, headers: { 'content-type': 'text/html', ...r.headers } });
      answer(res);
      res.end(r.body ?? '');
    });
    return req;
  });
  return { connected, asked, resolve, deps: { resolve, request } as unknown as WebPageDeps };
}

describe('webAddress', () => {
  it('opens https addresses of public names on the default port only', () => {
    expect(webAddress('http://Example.com/a?b=1#c')).toBe('https://example.com/a?b=1');
    expect(webAddress('/x', 'https://example.com/a/b')).toBe('https://example.com/x');
    for (const no of ['https://user:pw@example.com/', 'https://example.com:8443/', 'http://example.com:8080/', 'https://localhost/', 'https://printer/', 'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/', 'https://[::1]/', 'https://example.com./', 'file:///etc/passwd', 'javascript:alert(1)', '', 7, `https://example.com/${'a'.repeat(WEB_PAGE_LIMITS.URL_MAX)}`]) expect(webAddress(no), String(no)).toBeNull();
  });
});

describe('fetchWebPage', () => {
  it('reads a page\'s words and links, packed or not', async () => {
    const body = '<title>A &amp; B</title><script>var a = "</p><a href=/no>no</a>";</script><h1>Prices</h1><p>One <b>two</b></p><ul><li>x</li></ul><a href="/next?p=2#top">Next</a><a href="http://127.0.0.1/">home</a><a href="javascript:x()">js</a>';
    const s = site({ 'https://example.com/': { body }, 'https://example.com/gz': { headers: { 'content-encoding': 'gzip' }, body: gzipSync(body) } }, {});
    const page = { title: 'A & B', links: [{ text: 'Next', url: 'https://example.com/next?p=2' }], cut: false };
    for (const url of ['https://example.com/', 'https://example.com/gz']) {
      const r = await fetchWebPage(url, s.deps);
      expect(r).toMatchObject({ ok: true, page: { url, ...page } });
      expect(r.ok && r.page.text).toContain('Prices\n\nOne two');
      expect(r.ok && r.page.text).toContain('- x');
      expect(r.ok && r.page.text).not.toContain('var a');
    }
  });

  it('connects to the address it checked, and to none on a private network', async () => {
    const pages = { 'https://a.example/': { body: 'hi' }, 'https://b.example/': { body: 'hi' }, 'https://c.example/': { status: 302, headers: { location: 'https://c.example/2' } }, 'https://c.example/2': { body: 'secret' } };
    const s = site(pages, {
      'a.example': ['192.168.0.10'],
      'b.example': ['93.184.216.34', '10.0.0.1'],
      // Public at the first look, private at the next.
      'c.example': [['93.184.216.34'], ['127.0.0.1']],
    });
    for (const url of ['https://a.example/', 'https://b.example/', 'https://c.example/']) {
      expect(await fetchWebPage(url, s.deps)).toEqual({ ok: false, code: 'private', reason: 'that name leads to an address on a private network' });
    }
    expect(s.connected).toEqual(['93.184.216.34']);
    // One look-up a request, never a second one for the same connection.
    expect(s.resolve).toHaveBeenCalledTimes(4);
  });

  it('follows a redirect only where it may, and not for ever', async () => {
    const s = site({
      'https://a.example/': { status: 301, headers: { location: 'https://b.example/x' } },
      'https://b.example/x': { body: 'there' },
      'https://in.example/': { status: 302, headers: { location: 'http://192.168.0.1/admin' } },
      'https://loop.example/': { status: 302, headers: { location: '/' } },
      'https://login.example/': { status: 401 },
      'https://gone.example/': { status: 404 },
      'https://ill.example/': { status: 503 },
      'https://pdf.example/': { headers: { 'content-type': 'application/pdf' } },
    }, {});
    expect(await fetchWebPage('https://a.example/', s.deps)).toMatchObject({ ok: true, page: { url: 'https://b.example/x', text: 'there' } });
    s.asked.length = 0;
    expect(await fetchWebPage('https://a.example/', { ...s.deps, mayFollow: () => false })).toMatchObject({ ok: false, code: 'elsewhere' });
    expect(await fetchWebPage('https://in.example/', s.deps)).toMatchObject({ ok: false });
    expect(s.asked).toEqual(['https://a.example/', 'https://in.example/']);
    expect(await fetchWebPage('https://loop.example/', s.deps)).toEqual({ ok: false, code: 'redirects', reason: 'the page redirects too many times' });
    expect(await fetchWebPage('https://login.example/', s.deps)).toMatchObject({ ok: false, code: 'sign_in', reason: expect.stringContaining('needs a sign-in') });
    expect(await fetchWebPage('https://pdf.example/', s.deps)).toMatchObject({ ok: false, code: 'not_text', reason: expect.stringContaining('no page of text') });
    expect(await fetchWebPage('https://gone.example/', s.deps)).toMatchObject({ ok: false, code: 'missing' });
    expect(await fetchWebPage('https://ill.example/', s.deps)).toMatchObject({ ok: false, code: 'status' });
  });

  it('answers a packing it does not know, or one that is broken, in words', async () => {
    for (const encoding of ['constructor', '__proto__', 'toString', 'zstd']) {
      expect(await fetchWebPage('https://a.example/', site({ 'https://a.example/': { headers: { 'content-encoding': encoding }, body: 'x' } }, {}).deps), encoding).toEqual({ ok: false, code: 'unreachable', reason: 'the site answered in a form wmux does not read' });
    }
    expect(await fetchWebPage('https://a.example/', site({ 'https://a.example/': { headers: { 'content-encoding': 'gzip' }, body: 'not packed' } }, {}).deps)).toMatchObject({ ok: false });
  });

  const readBody = (body: string) => fetchWebPage('https://slow.example/', site({ 'https://slow.example/': { body: `<script></script>${body}` } }, {}).deps);
  it('tells a page that has its words from scripts, and no short page without them', async () => {
    const s = site({
      'https://app.example/': { body: '<title>Shop</title><div id="root"></div><noscript>Turn on scripts</noscript><script src="/app.js"></script>' },
      'https://short.example/': { body: '<p>Sold out</p>' },
      'https://count.example/': { body: '<p>Lamp</p><p>Sold out</p><script async src="https://stats.example/a.js"></script>' },
      'https://needs.example/': { body: '<p>Loading</p><noscript><p>Please enable JavaScript.</p></noscript><script src="/app.js"></script>' },
      'https://long.example/': { body: `<script>x()</script><p>${'word '.repeat(60)}</p>` },
    }, {});
    const scripted = async (url: string) => { const r = await fetchWebPage(url, s.deps); return r.ok && r.page.scripted; };
    expect([await scripted('https://app.example/'), await scripted('https://short.example/'), await scripted('https://long.example/')]).toEqual([true, undefined, undefined]);
    expect([await scripted('https://count.example/'), await scripted('https://needs.example/')]).toEqual([undefined, true]);
  });

  // Each has a word to read, so that it is looked at for its scripts.
  it.each([
    ['places for an app', '<div id=app'.repeat(95_000)],
    ['tags', '<div '.repeat(200_000)],
    ['short noscripts', '<noscript>'.repeat(100_000)],
    ['long noscripts', `<noscript>${'a'.repeat(285)}`.repeat(3_500)],
    ['signs', `<noscript>${'<'.repeat(900_000)}`],
  ])('reads a page of %s that never close without a wait', async (_what, body) => {
    const from = performance.now();
    expect(await readBody(`x${body}`)).toMatchObject({ ok: true, page: { text: 'x' } });
    expect(performance.now() - from).toBeLessThan(1_000);
  });

  it('stops at its limits', async () => {
    const big = 'word '.repeat(400_000);
    const s = site({ 'https://a.example/': { body: big }, 'https://a.example/gz': { headers: { 'content-encoding': 'gzip' }, body: gzipSync(big) } }, {});
    for (const url of ['https://a.example/', 'https://a.example/gz']) {
      const r = await fetchWebPage(url, s.deps);
      expect(r).toMatchObject({ ok: true, page: { cut: true } });
      expect(r.ok && r.page.text.length).toBe(WEB_PAGE_LIMITS.TEXT);
    }
    // Unpacking stops with it, whatever is still packed.
    const unpacked = vi.spyOn(Gunzip.prototype, 'destroy');
    await fetchWebPage('https://a.example/gz', s.deps);
    expect(unpacked).toHaveBeenCalled();
    unpacked.mockRestore();
    const more = await fetchWebPage('https://a.example/', { ...s.deps, text: 100_000 });
    expect(more.ok && more.page.text.length).toBe(100_000);
    const ko = await fetchWebPage('https://ko.example/', site({ 'https://ko.example/': { body: '\uAC00'.repeat(40_000) } }, {}).deps);
    expect(ko.ok && ko.page.text.length).toBe(WEB_PAGE_LIMITS.TEXT / 2);
  });
});

describe('readHtml', () => {
  it('resolves links as the page says, and drops nothing after an empty element', () => {
    const r = readHtml('<base href="/"><svg class="i" /><p>all <a href="guide/start">Start</a></p>', 'https://docs.example/a/b/page');
    expect(r).toMatchObject({ text: 'all Start', links: [{ url: 'https://docs.example/guide/start' }] });
    expect(readHtml('<a title = "a > b" href="/ok">ok</a><a title\n=\n\'c > d\' href=/two>two</a>', 'https://a.example/').links.map((l) => l.url)).toEqual(['https://a.example/ok', 'https://a.example/two']);
    expect(readHtml('<p>pl\u200Bain \u202Etext&#8203;</p>', 'https://a.example/').text).toBe('plain text');
    expect(readHtml('<script src="x"/><p>read</p>', 'https://a.example/', true).text).toBe('read');
    expect(readHtml('<script src="x"/><p>code</p></script>read', 'https://a.example/').text).toBe('read');
  });

  it('reads odd markup without losing its place', () => {
    const r = readHtml('<!doctype html><!-- <a href="/no">no</a> -->\u0130\u0130 1 < 2 <a title="a > b" href=\'/ok\'>ok</a><p>&#x41;&#0;&unknown;</p><script>x', 'https://example.com/');
    expect(r.links).toEqual([{ text: 'ok', url: 'https://example.com/ok' }]);
    expect(r.text).toBe('\u0130\u0130 1 < 2 ok\nA&unknown;');
  });
});
