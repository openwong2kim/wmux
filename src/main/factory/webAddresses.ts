// Which pages a bot may open with web_read (botWebRead.ts), per conversation,
// in memory:
//  - the very address the owner wrote, query included; and any path on a site
//    they named alone (with or without https:// or www.) in a short message of
//    their own words, no query, since the bot composes that address itself;
//  - an address a search of this conversation returned, or a link main saw on
//    a page it fetched for it: that address only. A page whose path the bot
//    composed may repeat that path in its links, so of those only the ones on
//    its own site count, and they lead no further than it could.
// Nothing the bot wrote ever adds one. The owner's words are the `human` cards
// the room store holds as theirs and what they typed as an answer, never a
// wake's own text; a message drafted from a look's suggestion or a picked
// option is the bot's wording and adds none.
//
// Keyed by the conversation's id, so a routine's own conversation and the
// bot's do not share. After a restart or a new conversation the owner's part
// comes back from the owner's cards the prompt shows; the rest is found again.

import type { RoomCard } from '../../shared/room';
import type { WakeItem } from '../../shared/wake';
import { conversationId } from './conversationMarks';
import { webAddress } from './webPage';

/** The owner's addresses as kept with a routine (BotRoutine.web). */
export interface OwnerAddresses { hosts: string[]; urls: string[]; /** Of `urls`, those in the owner's own words (ownAddresses): of a page's routine. */ own?: string[] }
/** What a routine is to keep, or why it cannot. */
export type RoutineWeb = OwnerAddresses | { tooMany: string } | undefined;

export const WEB_ADDRESS_LIMITS = { SEEN: 2_000, OWNER: 200, ROUTINE: 20, CUT: 30, CONVERSATIONS: 200 } as const;

/** `own`: of `urls`, those in the owner's own words. `near`: same-site links on
 *  a page whose path the bot composed. */
interface Book { hosts: Set<string>; urls: Set<string>; own: Set<string>; seen: Set<string>; near: Set<string>; cut: Set<string>; /** The page a changed page's run is about. */ watched?: string; /** Such a run has read a chat. */ chat?: true; /** What it opened by its own pick: pages of the watched site, and others. */ picked?: { site: Set<string>; found: Set<string> } }
const books = new Map<string, Book>();

const bare = (host: string): string => host.replace(/^www\./, '');
const hostOf = (url: string): string => bare(new URL(url).hostname);

/** Top-level names that are file endings too: "setup.py" is no site unless
 *  written with https://, www. or a path. */
const FILE_ENDINGS = new Set(['md', 'py', 'rs', 'sh', 'pl', 'cc', 'so', 'ps', 'zip', 'mov', 'java', 'app', 'bat', 'bin', 'cab']);

/** The words of an owner's card: its title is the start of its body, cut. */
export function cardWords(card: Pick<RoomCard, 'title' | 'body'>): string {
  return card.body?.trim() ? card.body : card.title;
}

/** Without the punctuation of the sentence around it. */
function trimmed(word: string): string {
  let w = word;
  for (;;) {
    const open = ({ ')': '(', ']': '[', '}': '{' } as Record<string, string>)[w.at(-1) ?? ''];
    if (!/[.,;:!?*_~'|]$/.test(w) && !(open && w.split(open).length < w.split(w.at(-1) as string).length)) return w;
    w = w.slice(0, -1);
  }
}

/** An address as written, and without the words stuck to its end ("...?v=abc"
 *  plus a Korean particle): the site is the same, and either may be meant. */
function addressesOf(raw: string, scheme: string): string[] {
  const rest = raw.slice(scheme.length);
  const at = rest.search(/[/?#]/);
  const authority = at < 0 ? rest : rest.slice(0, at);
  // Other letters inside a name are part of it; at its end they are not.
  // No `i` flag with \P{ASCII}: it would count "s" and "k" as such letters.
  const stuck = /^([a-zA-Z0-9.:-]*[a-zA-Z0-9])\P{ASCII}[^.]*$/u.exec(authority);
  if (stuck) return [`https://${stuck[1]}${at < 0 ? '' : rest.slice(at)}`];
  const whole = `https://${rest}`;
  const cut = at < 0 ? whole : trimmed(whole.replace(/\P{ASCII}+$/u, ''));
  return [...new Set([whole, cut])];
}

/** A message whose words are taken as the owner's own: a short one, naming a
 *  few sites, with nothing quoted. */
const OWN_WORDS = { CHARS: 500, HOSTS: 3, LINES: 3 } as const;

/** Every address in a text: its site, and whether it is the site alone. */
function addressesIn(text: string): { host: string; url: string; front: boolean }[] {
  const out: { host: string; url: string; front: boolean }[] = [];
  const take = (candidates: string[], bareName: boolean): void => {
    for (const c of candidates) {
      const url = webAddress(c);
      if (!url) continue;
      const u = new URL(url);
      if (bareName && FILE_ENDINGS.has(u.hostname.split('.').pop() ?? '')) continue;
      out.push({ host: bare(u.hostname), url, front: u.pathname === '/' && !u.search });
    }
  };
  for (const chunk of text.split(/[\s<>"`\u201C\u201D\u3001\u3002\u300C\u300D\uFF0C]+|[,;)\]](?=https?:\/\/)/iu)) {
    // Cut short where it was stored: no telling what the address was.
    if (chunk.endsWith('\u2026')) continue;
    const from = chunk.search(/https?:\/\//i);
    if (from >= 0) {
      const word = trimmed(chunk.slice(from));
      take(addressesOf(word, /^https?:\/\//i.exec(word)?.[0] ?? ''), false);
      continue;
    }
    for (const part of chunk.split(/[(){}[\]',|]+/)) {
      const word = trimmed(part);
      if (!/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+([/?#:]|$|\P{ASCII})/u.test(word)) continue;
      take(addressesOf(word, ''), !/^www\./i.test(word) && !word.includes('/'));
    }
  }
  return out;
}

/** Words the owner quotes: a fence, code, or text in quotation marks, to the
 *  end when it is not closed. */
const QUOTED = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`]*(?:`|$)|"[^"]*(?:"|$)|[\u201c\u201d\u201e][^\u201c\u201d]*(?:[\u201c\u201d]|$)|\u00ab[^\u00bb]*(?:\u00bb|$)|\u300c[^\u300d]*(?:\u300d|$)|\u300e[^\u300f]*(?:\u300f|$)|(?<![\p{L}\p{N}])['\u2018][^'\u2019]*(?:['\u2019]|$)/gu;

/** The addresses in words the owner wrote. An address with a path or a query
 *  is that address only. A site named alone is the whole site in a message of
 *  the owner's own words, and its front page in one that may hold somebody
 *  else's (a pasted mail) or where it stands in quotes. Pure. */
export function ownerAddresses(text: string): OwnerAddresses {
  const all = addressesIn(text);
  const own = text.length < OWN_WORDS.CHARS && new Set(all.map((a) => a.host)).size <= OWN_WORDS.HOSTS && !/^\s*[>|]/m.test(text);
  return { hosts: own ? [...new Set(addressesIn(text.replace(QUOTED, ' ')).flatMap((a) => (a.front ? [a.host] : [])))] : [], urls: [...new Set(all.map((a) => a.url))] };
}

/** The head of a mail, or the line above an answered one. */
const MAIL = /^\s*(?:from|sent|to|cc|subject|date|\ubcf4\ub0b8 ?\uc0ac\ub78c|\ubc1b\ub294 ?\uc0ac\ub78c|\uc81c\ubaa9|\ub0a0\uc9dc|od|do|temat|data|\u53d1\u4ef6\u4eba|\u6536\u4ef6\u4eba|\u4e3b\u9898|\u65e5\u671f)\s*[:\uff1a]|^\s*-{2,}.*(?:original|forwarded|\uc6d0\ubcf8|\uc804\ub2ec)|\bwrote:\s*$/imu;

/** The addresses a message names in the owner's own words: what they quote or
 *  paste may be somebody else's, who wants it opened. Nothing tells a paste for
 *  sure, so only a short message of a few lines counts, with no mail in it, and
 *  of it the first line. Pure. */
export function ownAddresses(text: string): string[] {
  const at = text.split('\n').findIndex((l) => l.trim());
  if (text.length >= OWN_WORDS.CHARS || text.split('\n').filter((l) => l.trim()).length > OWN_WORDS.LINES || /^\s*[>|]/m.test(text) || MAIL.test(text)) return [];
  const lines = text.replace(QUOTED, (quoted) => quoted.replace(/[^\n]/g, ' ')).split('\n');
  return [...new Set(addressesIn(lines[at] ?? '').map((a) => a.url))];
}

/** Who wrote an address in the bot's conversation, `message` being what the turn
 *  runs on: the owner in `own` words, somebody in what they quoted or `pasted`,
 *  or, as far as is known, the `bot`. */
export function whoWrote(botId: string, url: string, message: string): 'own' | 'pasted' | 'bot' {
  const b = book(botId);
  if (b?.own.has(url) || ownAddresses(message).includes(url)) return 'own';
  return b?.urls.has(url) || ownerAddresses(message).urls.includes(url) ? 'pasted' : 'bot';
}

function book(botId: string): Book | null {
  const id = conversationId(botId);
  if (!id) return null;
  const had = books.get(id);
  const b = had ?? { hosts: new Set(), urls: new Set(), own: new Set(), seen: new Set(), near: new Set(), cut: new Set() };
  // Newest last, so the oldest conversations go first.
  books.delete(id);
  books.set(id, b);
  while (books.size > WEB_ADDRESS_LIMITS.CONVERSATIONS) books.delete(books.keys().next().value as string);
  return b;
}

function add(to: Set<string>, values: readonly string[], max: number): void {
  for (const v of values) {
    to.delete(v);
    to.add(v);
  }
  while (to.size > max) to.delete(to.values().next().value as string);
}

/** The owner's addresses for the bot's live conversation: from their words,
 *  or as kept with a routine. */
export function noteOwnerAddresses(botId: string, from: string | OwnerAddresses): void {
  const b = book(botId);
  if (!b) return;
  const a = typeof from === 'string' ? ownerAddresses(from) : from;
  add(b.hosts, a.hosts, WEB_ADDRESS_LIMITS.OWNER);
  add(b.urls, a.urls, WEB_ADDRESS_LIMITS.OWNER);
  add(b.own, typeof from === 'string' ? ownAddresses(from) : from.own ?? [], WEB_ADDRESS_LIMITS.OWNER);
}

/** What the wakes of an owner's card say of it: `own` words, or drafted from
 *  a `suggestion` of any of its bots; `none` on record. */
export function cardWakes(cardId: string, wakes: readonly Pick<WakeItem, 'reason'>[]): 'own' | 'suggestion' | 'none' {
  const of = wakes.flatMap((w) => (w.reason.kind === 'human' && (w.reason.clientMessageId === cardId || w.reason.runId === `run-${cardId}`) ? [w.reason] : []));
  return of.length === 0 ? 'none' : of.some((r) => r.suggestion || r.drafted) ? 'suggestion' : 'own';
}

/** The owner's cards among `cards`, but none a wake says came from a
 *  suggestion. A card with no wake on record cannot be told, and adds none. */
export function noteOwnerCards(botId: string, cards: readonly RoomCard[], wakes: readonly WakeItem[]): void {
  for (const c of cards) {
    if (c.kind !== 'human' || c.actor.kind !== 'human') continue;
    if (cardWakes(c.id, wakes) !== 'own') continue;
    noteOwnerAddresses(botId, cardWords(c));
  }
}

/** Addresses a search returned. */
export function noteSeenAddresses(botId: string, raw: readonly string[]): void {
  const b = book(botId);
  if (b) add(b.seen, raw.flatMap((r) => webAddress(r) ?? []), WEB_ADDRESS_LIMITS.SEEN);
}

/** The page that the running turn is about (a changed page started it). */
export function notePage(botId: string, url: string): void {
  const b = book(botId);
  if (!b) return;
  b.watched = url;
  add(b.seen, [url], WEB_ADDRESS_LIMITS.SEEN);
}
/** Such a turn reads a chat, or the like, now (PAGE_TURN_TOOLS `chat`). */
export function noteChatRead(botId: string): void {
  const b = book(botId);
  if (b) b.chat = true;
}
/** The site of the watched page: its name and the names below it. Not the name
 *  above, where others may have pages too. */
const onSite = (url: string, watched: string): boolean => hostOf(url) === hostOf(watched) || hostOf(url).endsWith(`.${hostOf(watched)}`);

/** Of its own pick such a turn opens this many pages. Which ones it picks tells
 *  whoever wrote them something of what its prompt says: about 20 bits a turn for
 *  the watched page's own author, which is known and accepted. */
export const PAGE_TURN_PICKS = { SITE: 3, FOUND: 2 } as const;

/** Why such a turn may not open an address it knows, or null. Once it has read a
 *  chat, only addresses that no page, and nobody whose mail the owner pasted,
 *  chose are left. */
export function pageBars(botId: string, url: string): 'chat' | keyof typeof PAGE_TURN_PICKS | null {
  const b = book(botId);
  if (!b) return 'chat';
  if (url === b.watched || b.own.has(url)) return null;
  if (b.chat) return 'chat';
  const [of, kind] = picksOf(b, url);
  return of.has(url) || of.size < PAGE_TURN_PICKS[kind] ? null : kind;
}
/** It opens this address now. */
export function notePagePick(botId: string, url: string): void {
  const b = book(botId);
  if (b && url !== b.watched && !b.own.has(url)) picksOf(b, url)[0].add(url);
}
function picksOf(b: Book, url: string): [Set<string>, keyof typeof PAGE_TURN_PICKS] {
  const picked = b.picked ??= { site: new Set(), found: new Set() };
  return b.watched !== undefined && onSite(url, b.watched) ? [picked.site, 'SITE'] : [picked.found, 'FOUND'];
}

/** A page main fetched for the bot, opened as `how`: its address and links. In
 *  a changed page's run only links to that page's own site: which one the bot
 *  takes would tell another site what its prompt says of the owner. */
export function notePageAddresses(botId: string, how: 'listed' | 'site', page: { url: string; links: readonly { url: string }[] }): void {
  const b = book(botId);
  const about = b?.watched;
  const all = [page.url, ...page.links.map((l) => l.url).filter((l) => { const url = about === undefined ? null : webAddress(l); return about === undefined || (url !== null && onSite(url, about)); })];
  if (how === 'listed') { noteSeenAddresses(botId, all); return; }
  if (b) add(b.near, all.flatMap((r) => webAddress(r) ?? []).filter((u) => hostOf(u) === hostOf(page.url)), WEB_ADDRESS_LIMITS.SEEN);
}

/** The pages this conversation read only the start of (web_read `cut`),
 *  newest last: a skill made here says so (skill.rpc.ts). One read whole
 *  later is none. Saved with the conversation (BotSessionRecord.cutPages),
 *  which still holds that part after a restart. */
export function noteCutPage(botId: string, url: string, cut = true): void {
  const b = book(botId);
  if (cut && b) add(b.cut, [url], WEB_ADDRESS_LIMITS.CUT);
  else b?.cut.delete(url);
}
export function cutPages(botId: string): string[] {
  const id = conversationId(botId);
  return [...((id && books.get(id)?.cut) || [])];
}

/** Why the bot may open `url` (as webAddress gives it), or null: `listed`,
 *  the very address is known; `site`, a path on a site the owner wrote, or a
 *  link that may repeat what the bot composed. */
export function mayOpen(botId: string, url: string): 'listed' | 'site' | null {
  const b = book(botId);
  if (!b) return null;
  if (b.seen.has(url) || b.urls.has(url)) return 'listed';
  return b.near.has(url) || (!new URL(url).search && b.hosts.has(hostOf(url))) ? 'site' : null;
}

/** Whether a redirect from an address opened as `how` may be followed. A
 *  listed address was no wording of the bot's, so where its site sends a
 *  visitor holds nothing of the bot's either. A path the bot composed stays on
 *  its site, or goes to an address it could open itself. In a changed page's
 *  run a link of that page's site stays on it too: it was the bot's pick, and
 *  could lead through that site to somebody else's. */
export function mayFollow(botId: string, how: 'listed' | 'site', start: string, next: string): boolean {
  const b = book(botId);
  if (b?.watched !== undefined && start !== b.watched && !b.own.has(start) && onSite(start, b.watched)) return onSite(next, b.watched);
  return how === 'listed' || hostOf(start) === hostOf(next) || mayOpen(botId, next) !== null;
}

/** What to keep with a routine the bot sets now: the owner's addresses of
 *  this conversation that the routine's own text names, and all those in the
 *  message it is set from. `had`: a changed routine keeps its own. `page`: with
 *  which of them are in the owner's own words. */
export function routineAddresses(botId: string, text: string, message: string, had?: OwnerAddresses, page = false): RoutineWeb {
  const b = book(botId);
  const named = addressesIn(text);
  const said = ownerAddresses(message);
  const pick = (own: Set<string> | undefined, names: string[], words: string[], old: string[] = []): string[] =>
    [...new Set([...old, ...words, ...names.filter((n) => own?.has(n))])];
  return routineWeb({ hosts: pick(b?.hosts, named.map((a) => a.host), said.hosts, had?.hosts), urls: pick(b?.urls, named.map((a) => a.url), said.urls, had?.urls), ...(page ? { own: pick(b?.own, named.map((a) => a.url), ownAddresses(message), had?.own) } : {}) });
}

/** `out` to keep with a routine: refused whole over the limit, never cut. */
export function routineWeb(out: OwnerAddresses | undefined): RoutineWeb {
  if (!out || out.hosts.length + out.urls.length === 0) return undefined;
  return Math.max(out.hosts.length, out.urls.length) > WEB_ADDRESS_LIMITS.ROUTINE
    ? { tooMany: `a routine keeps at most ${WEB_ADDRESS_LIMITS.ROUTINE} web addresses, and with this one it would have more; set another routine for the rest` }
    : out;
}

/** OwnerAddresses as stored, or undefined. */
export function parseOwnerAddresses(raw: unknown): OwnerAddresses | undefined {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, WEB_ADDRESS_LIMITS.ROUTINE) : []);
  if (!r) return undefined;
  const hosts = list(r.hosts).filter((h) => !h.includes('/') && webAddress(`https://${h}/`) === `https://${h}/` && bare(h) === h);
  const urls = list(r.urls).filter((u) => webAddress(u) === u);
  const own = list(r.own).filter((u) => urls.includes(u));
  return hosts.length + urls.length > 0 ? { hosts, urls, ...(own.length > 0 ? { own } : {}) } : undefined;
}

/** Test-only. */
export function __resetWebAddressesForTesting(): void {
  books.clear();
}
