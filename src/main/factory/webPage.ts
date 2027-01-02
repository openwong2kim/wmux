// One web page as text, fetched by main (botWeb.ts readWebPage decides which).
// https only, public addresses only: the names are resolved here, checked, and
// the socket goes to the address that was checked (connectors/oauthFetch.ts
// oauthLookup). Every redirect is a new address, checked the same way. No
// cookies, no sign-in, no proxy.

import { request } from 'node:https';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { oauthLookup } from '../connectors/oauthFetch';

export const WEB_PAGE_LIMITS = {
  URL_MAX: 2_000,
  /** Bytes read of a page; what follows is left. */
  BYTES: 1024 * 1024,
  /** Characters of its text, one outside ASCII counting as two: Korean text
   *  is about twice the tokens. */
  TEXT: 30_000,
  /** Links kept of it. */
  LINKS: 500,
  REDIRECTS: 5,
  TIMEOUT_MS: 15_000,
} as const;

export interface WebLink { text: string; url: string }
/** `scripted`: it has its words from scripts, in a browser only. */
export interface WebPage { url: string; title: string; text: string; cut: boolean; links: WebLink[]; scripted?: true }
/** Why a page was not read, for what acts on it (pageWatch.ts); `reason` says it
 *  in words. */
export type WebPageCode = 'elsewhere' | 'redirects' | 'sign_in' | 'missing' | 'status' | 'not_text' | 'timeout' | 'private' | 'unreachable';

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The same site: the same name, or one below the other. */
export function sameSite(a: string, b: string): boolean {
  const [x, y] = [a, b].map((url) => new URL(url).hostname.replace(/^www\./, ''));
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
}

/** An address as it is opened: https (an http one is rewritten), the default
 *  port, a public-looking host name, no user name, no fragment. Or null. Pure. */
export function webAddress(raw: unknown, base?: string): string | null {
  if (typeof raw !== 'string' || raw.length > WEB_PAGE_LIMITS.URL_MAX) return null;
  let u: URL;
  try {
    u = new URL(raw.trim(), base);
  } catch {
    return null;
  }
  if (u.protocol === 'http:' && !u.port) u.protocol = 'https:';
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.port || u.username || u.password || isIP(host) || !HOST.test(host)) return null;
  u.hash = '';
  return u.href.length <= WEB_PAGE_LIMITS.URL_MAX ? u.href : null;
}

const NAMED: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', copy: '\u00a9', middot: '\u00b7', bull: '\u2022',
};

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (whole, e: string) => {
    if (e[0] !== '#') return NAMED[e.toLowerCase()] ?? whole;
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : '';
  });
}

/** A page with scripts is `scripted` when it has no text, or has less than this
 *  and an empty place for an app, or says that it needs JavaScript. Every run is
 *  bounded: the page may be made to be slow to read. */
const SCRIPTED_TEXT = 200;
const SCRIPT = /<script\b/i;
const APP_SHELL = /<(?:div|main|section)\b[^<>]{0,300}\bid\s{0,5}=\s{0,5}["']?(?:root|app|main|mount|__next|__nuxt|___gatsby)\b[^<>]{0,300}>\s{0,200}<(?:\/|noscript|script)/i;
const NEEDS_SCRIPTS = /<noscript\b[^<]{0,300}(?:<[^<]{0,300}){0,10}?(?:javascript|자바스크립트)/i;
const scripted = (raw: string, text: string): boolean => text.length < SCRIPTED_TEXT && SCRIPT.test(raw) && (text === '' || APP_SHELL.test(raw) || NEEDS_SCRIPTS.test(raw));

/** Elements whose content is not text to read. */
const DROPPED = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'textarea', 'select']);
const BLOCKS = new Set(['p', 'div', 'br', 'hr', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'tr', 'table', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside', 'pre', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'figure', 'figcaption', 'form', 'title', 'head', 'body']);

/** Without characters nobody sees (zero-width, direction marks, soft hyphens). */
const seen = (s: string): string => s.replace(/\p{Cf}+/gu, '');
const tidy = (s: string): string => seen(decode(s)).replace(/[\p{Cc}\s]+/gu, ' ').trim();

/** Where the tag opened at `lt` ends (past its `>`, quotes respected). */
function tagEnd(html: string, lt: number): number {
  let quote = '';
  // The last character that is no space: a value may stand apart from its `=`.
  let last = '';
  for (let i = lt + 1; i < html.length; i += 1) {
    const c = html[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if ((c === '"' || c === '\'') && last === '=') quote = c;
    else if (c === '>') return i + 1;
    if (!/\s/.test(c)) last = c;
  }
  return html.length;
}

function hrefOf(tag: string): string | null {
  const m = /\shref\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i.exec(tag);
  return m ? decode(m[1].replace(/^["']|["']$/g, '')).trim() : null;
}

/** The start of a text that fits `most` (as WEB_PAGE_LIMITS.TEXT counts). */
function fitted(text: string, most: number): string {
  let left = most;
  let at = 0;
  while (at < text.length && (left -= text.charCodeAt(at) < 128 ? 1 : 2) >= 0) at += 1;
  return text.slice(0, at);
}

/** A page's title, words and links, in one pass over it. Pure. */
export function readHtml(html: string, page: string, xhtml = false): { title: string; text: string; links: WebLink[] } {
  // ASCII only: other letters may change length, and with it every index.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const out: string[] = [];
  const links = new Map<string, WebLink>();
  let base = page;
  let based = false;
  let title = '';
  let titleFrom = -1;
  let link: { url: string; from: number } | null = null;
  let at = 0;
  while (at < html.length) {
    const lt = html.indexOf('<', at);
    if (lt < 0) { out.push(html.slice(at)); break; }
    if (lt > at) out.push(html.slice(at, lt));
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    const m = /^<(\/?)([a-z][a-z0-9-]{0,30})/.exec(lower.slice(lt, lt + 34));
    if (!m) {
      // `<` that opens no tag is text, but for a doctype or an instruction.
      if (/^<[!?]/.test(lower.slice(lt, lt + 2))) at = tagEnd(html, lt);
      else { out.push('<'); at = lt + 1; }
      continue;
    }
    const [, close, name] = m;
    const end = tagEnd(html, lt);
    at = end;
    // An empty element has no end tag to look for (in HTML: svg only).
    const empty = html[end - 2] === '/' && (xhtml || name === 'svg');
    if (!close && !empty && DROPPED.has(name)) {
      const shut = lower.indexOf(`</${name}`, end);
      at = shut < 0 ? html.length : tagEnd(html, shut);
      continue;
    }
    if (name === 'base' && !close && !based) {
      const to = hrefOf(html.slice(lt, Math.min(end, lt + 4_000)));
      try {
        if (to !== null) { base = new URL(to, page).href; based = true; }
      } catch { /* the page's own */ }
    }
    if (name === 'title' && !title) {
      if (!close) titleFrom = out.length;
      else if (titleFrom >= 0) { title = tidy(out.splice(titleFrom).join('')).slice(0, 200); titleFrom = -1; }
    }
    if (name === 'a') {
      if (link) {
        const words = tidy(out.slice(link.from).join('')).slice(0, 200);
        if (words && !links.has(link.url) && links.size < WEB_PAGE_LIMITS.LINKS) links.set(link.url, { text: words, url: link.url });
        link = null;
      }
      if (!close) {
        const href = hrefOf(html.slice(lt, Math.min(end, lt + 4_000)));
        const url = href !== null ? webAddress(href, base) : null;
        if (url) link = { url, from: out.length };
      }
    }
    if (BLOCKS.has(name)) out.push(name === 'li' && !close ? '\n- ' : '\n');
  }
  const text = seen(decode(out.join(''))).replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, text, links: [...links.values()] };
}

interface Answer { status: number; location?: string; type: string; body: Buffer; cut: boolean }

const UNPACK: Readonly<Record<string, () => NodeJS.ReadWriteStream>> = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress };

export interface WebPageDeps {
  /** Asked for each redirect's address (webAddress gave it). */
  mayFollow?: (url: string) => boolean;
  /** Characters of text kept, for a reader that is no model
   *  (WEB_PAGE_LIMITS.TEXT). */
  text?: number;
  /** Tests: the name lookup, and the request. */
  resolve?: Parameters<typeof oauthLookup>[1];
  request?: typeof request;
}

/** One request, no redirect followed. Rejects in words the bot can pass on. */
function ask(url: string, signal: AbortSignal, deps: WebPageDeps): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = (deps.request ?? request)(url, {
      method: 'GET', agent: false, signal, lookup: oauthLookup(false, deps.resolve),
      headers: { accept: 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8', 'accept-encoding': 'identity', 'user-agent': 'Mozilla/5.0 (compatible)' },
    }, (res) => {
      const status = res.statusCode ?? 0;
      const type = String(res.headers['content-type'] ?? '').toLowerCase();
      const done = (body: Buffer, cut: boolean): void => resolve({ status, type, body, cut, ...(res.headers.location ? { location: res.headers.location } : {}) });
      if (status >= 300 && status < 400) { res.destroy(); done(Buffer.alloc(0), false); return; }
      const encoding = String(res.headers['content-encoding'] ?? 'identity').toLowerCase();
      const unpack = Object.hasOwn(UNPACK, encoding) ? UNPACK[encoding] : undefined;
      if (!unpack && encoding !== 'identity') { res.destroy(); reject(new Error('the site answered in a form wmux does not read')); return; }
      // The limit is on what comes out, so a packed page grows no larger.
      const from: Readable = unpack ? (res.pipe(unpack()) as unknown as Readable) : res;
      // What is already received would go on being unpacked.
      const stop = (): void => { res.destroy(); from.destroy(); };
      const chunks: Buffer[] = [];
      let bytes = 0;
      let full = false;
      from.on('data', (c: Buffer) => {
        if (full) return;
        chunks.push(c);
        bytes += c.length;
        if (bytes >= WEB_PAGE_LIMITS.BYTES) { full = true; done(Buffer.concat(chunks).subarray(0, WEB_PAGE_LIMITS.BYTES), true); stop(); }
      });
      from.on('end', () => { if (!full) done(Buffer.concat(chunks), false); });
      const failed = (e: Error): void => { if (!full) reject(e); stop(); };
      res.on('error', failed);
      if (from !== res) from.on('error', failed);
    });
    req.on('error', reject);
    req.end();
  });
}

function decoder(type: string, body: Buffer): TextDecoder {
  const named = /charset\s*=\s*"?([\w-]+)/.exec(type)?.[1] ?? /<meta[^>]{0,200}charset\s*=\s*["']?([\w-]+)/i.exec(body.subarray(0, 2_048).toString('latin1'))?.[1];
  try {
    return new TextDecoder(named ?? 'utf-8');
  } catch {
    return new TextDecoder('utf-8');
  }
}

/** Fetch a page (an address webAddress gave). */
export async function fetchWebPage(start: string, deps: WebPageDeps = {}): Promise<{ ok: true; page: WebPage } | { ok: false; reason: string; code: WebPageCode }> {
  const signal = AbortSignal.timeout(WEB_PAGE_LIMITS.TIMEOUT_MS);
  let url = start;
  try {
    for (let hop = 0; ; hop += 1) {
      const r = await ask(url, signal, deps);
      if (r.status >= 300 && r.status < 400) {
        const next = webAddress(r.location, url);
        if (!next || deps.mayFollow?.(next) === false) return { ok: false, code: 'elsewhere', reason: 'the page sends its visitors on to an address wmux does not open for you (a sign-in page, often; a page that needs a sign-in is not read this way)' };
        if (hop >= WEB_PAGE_LIMITS.REDIRECTS) return { ok: false, code: 'redirects', reason: 'the page redirects too many times' };
        url = next;
        continue;
      }
      if (r.status === 401 || r.status === 403) return { ok: false, code: 'sign_in', reason: `the site does not show this page to wmux (${r.status}); a page that needs a sign-in is not read this way` };
      if (r.status < 200 || r.status >= 300) return { ok: false, code: r.status === 404 || r.status === 410 ? 'missing' : 'status', reason: `the site answered ${r.status}` };
      const kind = r.type.split(';')[0].trim();
      const html = kind === '' || kind === 'text/html' || kind === 'application/xhtml+xml';
      if (!html && !/^(text\/|application\/(json|xml)$|application\/[\w.-]+\+(json|xml)$)/.test(kind)) return { ok: false, code: 'not_text', reason: `it is no page of text (${kind.slice(0, 60)})` };
      const raw = decoder(r.type, r.body).decode(r.body);
      const read = html ? readHtml(raw, url, kind === 'application/xhtml+xml') : { title: '', text: seen(raw).trim(), links: [] };
      const text = fitted(read.text, deps.text ?? WEB_PAGE_LIMITS.TEXT);
      return { ok: true, page: { url, title: read.title, text, cut: r.cut || text.length < read.text.length, links: read.links, ...(html && scripted(raw, read.text) ? { scripted: true as const } : {}) } };
    }
  } catch (err) {
    if (signal.aborted) return { ok: false, code: 'timeout', reason: 'the site did not answer in time (wmux reads pages directly, without a proxy)' };
    const code = (err as { code?: string }).code;
    const message = err instanceof Error ? err.message : String(err);
    if (/^Unsafe OAuth address/.test(message)) return { ok: false, code: 'private', reason: 'that name leads to an address on a private network' };
    return { ok: false, code: 'unreachable', reason: code || /resolution failed|No OAuth address/.test(message) ? 'the site could not be reached (wmux reads pages directly, without a proxy)' : message.slice(0, 200) };
  }
}
