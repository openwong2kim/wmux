// Which pages a bot may open with web_read (botWebRead.ts), per conversation,
// in memory:
//  - a site the owner wrote (with or without https:// or www.): any path on it,
//    no query, since the bot composes that address itself; and the very address
//    the owner wrote, query included;
//  - an address a search of this conversation returned, or a link main saw on
//    a page it fetched for it: that address only.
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
export interface OwnerAddresses { hosts: string[]; urls: string[] }

export const WEB_ADDRESS_LIMITS = { SEEN: 2_000, OWNER: 200, ROUTINE: 20, CONVERSATIONS: 200 } as const;

interface Book { hosts: Set<string>; urls: Set<string>; seen: Set<string> }
const books = new Map<string, Book>();

const bare = (host: string): string => host.replace(/^www\./, '');
const hostOf = (url: string): string => bare(new URL(url).hostname);

/** Top-level names that are file endings too: "setup.py" is no site unless
 *  written with https://, www. or a path. */
const FILE_ENDINGS = new Set(['md', 'py', 'rs', 'sh', 'pl', 'cc', 'so', 'ps', 'zip', 'mov', 'java', 'app', 'bat', 'bin', 'cab']);

/** The addresses in words the owner wrote. Pure. */
export function ownerAddresses(text: string): OwnerAddresses {
  const hosts = new Set<string>();
  const urls = new Set<string>();
  for (const raw of text.split(/[\s<>"'`(){}[\]|,\u3001\u3002\uFF0C]+/u)) {
    const word = raw.replace(/[.;:!?*_~\u2026]+$/u, '');
    const schemed = /^https?:\/\//i.test(word);
    if (!word || (!schemed && !/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+([/?#:]|$|\P{ASCII})/u.test(word))) continue;
    // No `i` flag here: with it "s" and "k" are not ASCII.
    // Korean particles and the like stick to a name: "example.com\uC744".
    const cut = schemed ? word : word.replace(/^([a-zA-Z0-9.-]+)\P{ASCII}.*$/u, '$1');
    const url = webAddress(schemed ? cut.replace(/^([a-zA-Z]+:\/\/[a-zA-Z0-9.-]+)\P{ASCII}.*$/u, '$1') : `https://${cut}`);
    if (!url) continue;
    const u = new URL(url);
    if (!schemed && !/^www\./i.test(cut) && u.pathname === '/' && !cut.includes('/') && FILE_ENDINGS.has(u.hostname.split('.').pop() ?? '')) continue;
    hosts.add(bare(u.hostname));
    urls.add(url);
  }
  return { hosts: [...hosts], urls: [...urls] };
}

function book(botId: string): Book | null {
  const id = conversationId(botId);
  if (!id) return null;
  const had = books.get(id);
  const b = had ?? { hosts: new Set(), urls: new Set(), seen: new Set() };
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
}

/** The owner's cards among `cards`, but none a wake says came from a
 *  suggestion. A card with no wake on record cannot be told, and adds none. */
export function noteOwnerCards(botId: string, cards: readonly RoomCard[], wakes: readonly WakeItem[]): void {
  for (const c of cards) {
    if (c.kind !== 'human' || c.actor.kind !== 'human') continue;
    const of = wakes.filter((w) => w.reason.kind === 'human' && (w.reason.clientMessageId === c.id || w.reason.runId === `run-${c.id}`));
    if (of.length === 0 || of.some((w) => w.reason.kind === 'human' && w.reason.suggestion)) continue;
    noteOwnerAddresses(botId, `${c.title}\n${c.body ?? ''}`);
  }
}

/** Addresses a search returned, or main saw as links on a page it fetched. */
export function noteSeenAddresses(botId: string, raw: readonly string[]): void {
  const b = book(botId);
  if (b) add(b.seen, raw.flatMap((r) => webAddress(r) ?? []), WEB_ADDRESS_LIMITS.SEEN);
}

/** Why the bot may open `url` (as webAddress gives it), or null: `listed`,
 *  the very address is known; `site`, a path on a site the owner wrote. */
export function mayOpen(botId: string, url: string): 'listed' | 'site' | null {
  const b = book(botId);
  if (!b) return null;
  if (b.seen.has(url) || b.urls.has(url)) return 'listed';
  return !new URL(url).search && b.hosts.has(hostOf(url)) ? 'site' : null;
}

/** Whether a redirect from an address opened as `how` may be followed. A
 *  listed address was no wording of the bot's, so where its site sends a
 *  visitor holds nothing of the bot's either. A path the bot composed stays on
 *  its site, or goes to an address it could open itself. */
export function mayFollow(botId: string, how: 'listed' | 'site', start: string, next: string): boolean {
  return how === 'listed' || hostOf(start) === hostOf(next) || mayOpen(botId, next) !== null;
}

/** What to keep with a routine the bot sets now: the owner's addresses of
 *  this conversation that the routine's own text names, and all those in the
 *  message it is set from. `had`: a changed routine keeps its own. */
export function routineAddresses(botId: string, text: string, message: string, had?: OwnerAddresses): OwnerAddresses | undefined {
  const b = book(botId);
  const named = ownerAddresses(text);
  const said = ownerAddresses(message);
  const pick = (own: Set<string> | undefined, names: string[], words: string[], old: string[] = []): string[] =>
    [...new Set([...words, ...names.filter((n) => own?.has(n)), ...old])].slice(0, WEB_ADDRESS_LIMITS.ROUTINE);
  const out = { hosts: pick(b?.hosts, named.hosts, said.hosts, had?.hosts), urls: pick(b?.urls, named.urls, said.urls, had?.urls) };
  return out.hosts.length + out.urls.length > 0 ? out : undefined;
}

/** OwnerAddresses as stored, or undefined. */
export function parseOwnerAddresses(raw: unknown): OwnerAddresses | undefined {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, WEB_ADDRESS_LIMITS.ROUTINE) : []);
  if (!r) return undefined;
  const hosts = list(r.hosts).filter((h) => !h.includes('/') && webAddress(`https://${h}/`) === `https://${h}/` && bare(h) === h);
  const urls = list(r.urls).filter((u) => webAddress(u) === u);
  return hosts.length + urls.length > 0 ? { hosts, urls } : undefined;
}

/** Test-only. */
export function __resetWebAddressesForTesting(): void {
  books.clear();
}
