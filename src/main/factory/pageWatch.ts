// ─── A web page that starts a routine when it changes ──────────────────────
//
// The owner names one address; wmux opens it by itself, every so often, and
// wakes the bot only when something is new there. No model is asked, and
// nothing is said, while nothing changed. Rules:
//   - a look goes out as web_read's does (webPage.ts): https, public addresses
//     only, no cookies, no sign-in. A redirect is followed on the same site
//     only, and no address that holds a stored secret is opened;
//   - one look at a time, and per site HOST_GAP_MS apart and HOST_PER_HOUR an
//     hour at most, over every bot. A redirect counts as well: one that has to
//     wait is where the look goes on;
//   - what counts (PageRule): a line that was not there before, where dates,
//     times and plain numbers do not count unless the line has a price or a
//     percentage; the PART_LINES lines from a phrase on, compared exactly; or a
//     word that comes, or goes. Of a page that is cut, what only moved in from
//     past the cut is not new, but a list that is another one is. Of a part the
//     order counts too, and only what both looks agree on is remembered;
//   - the first look only remembers. A difference counts once a second look
//     CONFIRM_MS later finds it too: an advertisement or a counter is another
//     one by then. What only the second look found is left for the next one,
//     and what only the first found is known once that happened twice;
//   - a page that is new look after look wakes its bot once a day, any page
//     WAKES_A_DAY times and all of a bot's BOT_WAKES_A_DAY times. What is new
//     until the next wake is collected for it, and the owner is told once;
//   - a page that cannot be read is tried less and less often, and said once.
//     One that only says something with scripts counts as such, else it would
//     stay silent for ever; so does one where no line is as it was (a page for
//     maintenance, a robot check), and the owner may begin anew with it. So
//     does one that is cut when a word is to go from it: it may be past the cut;
//   - a watch that fails here, round after round, is said once too;
//   - when no site answers, it is this computer that is offline: that is not
//     held against the pages, for OFFLINE_MS at most;
//   - a change is on disk before its wake is queued and goes when that wake's
//     turn is done, when a turn it was handed to posted something (that turn may
//     have failed after it, or a quit have cut it), or when the owner cut it. So
//     no quit and no second try loses one or tells it twice. What the queue does
//     not know any more and nobody posted was not told.
//     A wake that ended without telling it comes again, later each time. Until
//     then the page is not looked at;
//   - what the page says is somebody else's words: they stand in the wake's
//     prompt, fenced, and in the routine's file here.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicReadJSON, atomicWriteJSON } from '../../daemon/util/atomicWrite';
import { ROUTINE_ID_RE, type RoutinePageTrouble, type RoutinePageView, type RoutineQuietHours, type PAGE_UNTOLD, type RoutinePageStuck } from '../../shared/botRoutine';
import { withoutHiddenText } from '../../shared/botTextScan';
import { inQuietHours } from './routines';
import type { WakeSinkApi } from './triggerEngine';
import type { WakeQueue } from './wakeQueue';
import type { WakeItem } from '../../shared/wake';
import { WEB_PAGE_LIMITS, fetchWebPage, sameSite, webAddress } from './webPage';

const DAY_MS = 24 * 3_600_000;

export const PAGE_WATCH = Object.freeze({
  /** The routines are gone through this often; no request goes out for that. */
  TICK_MS: 30_000,
  /** At the start, until what it needs is up. */
  START_MS: 1_000,
  CONFIRM_MS: 2 * 60_000,
  HOST_GAP_MS: 60_000,
  HOST_PER_HOUR: 12,
  /** Of a page: characters read, and lines looked at. */
  TEXT: 200_000,
  LINES: 5_000,
  /** Of a part. */
  PART_LINES: 30,
  PART_CHARS: 20_000,
  /** Lines remembered, and how long one that is gone is. */
  KNOWN: 10_000,
  KNOWN_DAYS: 30,
  /** What is told of a change: characters in all, and of one line. */
  CHARS: 4_000,
  LINE_CHARS: 500,
  /** Wakes in 24 hours: by one page, and of one bot by all of its pages. One
   *  that is handed over again counts again, as it takes a turn again. */
  WAKES_A_DAY: 6,
  BOT_WAKES_A_DAY: 20,
  /** New at more looks in a row than this: it changes all the time. */
  BUSY_LOOKS: 5,
  /** A routine that looks less often than this wakes its bot rarely anyway. */
  BUSY_EVERY_MS: 12 * 3_600_000,
  QUIET_LOOKS: 3,
  /** The first wait after a look that failed; doubled up to a day. */
  RETRY_MS: 15 * 60_000,
  TELL_AFTER: 3,
  /** No site answers for longer than this: the pages may be gone after all,
   *  and two dead addresses would stay unsaid for ever. */
  OFFLINE_MS: 3 * DAY_MS,
  /** A page of fewer lines may have changed when no line is as it was: one
   *  that only says "Sold out", and then "In stock". */
  FEW_LINES: 5,
  /** Lines at the end of a cut page: when most are gone, its list is another. */
  END_LINES: 5,
  /** A change that was not told is handed over again after this; doubled each
   *  time, up to a day. */
  AGAIN_MS: 5 * 60_000,
  /** Lines of a page shown after the first look, so that the owner sees when it
   *  is not what they meant (a list that only scripts bring). */
  SHOWN: 6,
  /** Of a change, the wakes remembered that it was handed to. */
  HANDED: 50,
  /** How long a redirect that has to wait leads where it led: a site that is
   *  asked HOST_PER_HOUR times makes it wait that long at most. */
  VIA_MS: 60 * 60_000,
  /** How long a look the owner asked for is theirs, whatever the hour: a site
   *  that was asked too often makes it wait an hour. */
  ASKED_MS: 2 * 60 * 60_000,
});

/** What the owner has watched. `part`: a phrase on the page. `word`: it comes,
 *  or with `gone` it goes. */
export interface PageRule { url: string; everyMs: number; part?: string; word?: string; gone?: true }

export type PageTrouble = RoutinePageTrouble;

// ── What counts as changed (pure) ──────────────────────────────────────────

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const CODES = 'usd|eur|krw|pln|jpy|cny|gbp|chf|cad|aud|nzd|sek|nok|dkk|czk|huf|inr|hkd|twd|sgd|brl|try|uah|rub|kr|won';
const DAY_NUMBER = '(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?';
/** Not where the number is a price's: "$15 may change", "May 10% off". */
const DATE_IN_WORDS = new RegExp(`\\b(?:${MONTH}\\s+${DAY_NUMBER}|(?<![\\d.,]|\\p{Sc}\\s?|\\b(?:${CODES})\\s)${DAY_NUMBER}\\s+${MONTH})(?:,?\\s+(?:19|20)\\d\\d)?\\b(?![.,]?\\d|\\s?(?:[%‰]|\\p{Sc}(?!\\s?\\d)|(?:원|円|元|zł|percent|퍼센트|${CODES})(?!\\p{L})))`, 'giu');
const DATES_AND_TIMES: readonly RegExp[] = [
  // One sign between all three, and a day there is: "15.99-25.99" is a price.
  /(?:19|20)\d\d\s?([-./])\s?(?:0?[1-9]|1[0-2])\s?\1\s?(?:0?[1-9]|[12]\d|3[01])(?!\d)(?:T(?=\d))?/g,
  /(?:19|20)\d\d\s?[년年]\s?(?:\d{1,2}\s?[월月]\s?(?:\d{1,2}\s?[일日])?)?/g,
  /\b(?:0?[1-9]|[12]\d|3[01])([-./])(?:0?[1-9]|[12]\d|3[01])\1(?:19|20)?\d\d\b(?![.,]\d)/g,
  /\d{1,2}\s?[월月]\s?\d{1,2}\s?[일日]/g,
  /(?:오전|오후|上午|下午)?\s?\d{1,2}:\d\d(?::\d\d)?(?:\s?[ap]\.?m\b\.?)?/gi,
  /(?:오전|오후)?\s?\d{1,2}시(?:\s?\d{1,2}분)?(?!간)/g,
  /\d{1,4}\s?(?:초|분|시간|일|주|개월|달|년)\s?전|방금(?:\s?전)?/g,
  /\b(?:\d{1,4}|an?)\s+(?:second|minute|min|hour|day|week|month|year)s?\s+ago\b|\bjust now\b|\b(?:today|yesterday)\b/gi,
  /오늘|어제|今天|昨天/g,
  DATE_IN_WORDS,
];
const DAY = '(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|[월화수목금토일]요일|(?:周|星期)[一二三四五六日天])';
/** A day of the week beside a date. */
const DAY_OF_DATE: readonly RegExp[] = [new RegExp(`\\b${DAY}[,.]?\\s*~`, 'gi'), new RegExp(`~\\s*(?:[(（]\\s*(?:${DAY}|[월화수목금토일一二三四五六日])\\s*[)）]|,?\\s*${DAY})`, 'gi')];
const PRICE = new RegExp(`[\\p{Sc}%‰]|\\d\\s?(?:[십백천만억十百千万萬億亿]\\s?){0,6}(?:원|円|元|zł|percent\\b|퍼센트|(?:${CODES})\\b)|\\b(?:${CODES})\\s?\\d`, 'iu');

/** A line as it is compared: its dates and times, and its numbers when it
 *  names no price or percentage, are all the same. */
export function lineKey(line: string): string {
  const price = PRICE.test(line);
  const dated = DATES_AND_TIMES.reduce((t, re) => t.replace(re, ' ~ '), line);
  const plain = DAY_OF_DATE.reduce((t, re) => t.replace(re, ' ~ '), dated);
  return (price ? plain : plain.replace(/\d(?:[\d.,]*\d)?/g, '#')).replace(/\s+/g, ' ').trim();
}

const tidy = (s: string): string => withoutHiddenText(s).normalize('NFC').replace(/\s+/g, ' ').trim();
const folded = (s: string): string => tidy(s).toLowerCase();

/** A long line by its sentences, or data by its values, so that one that
 *  changed is told and not the start of them all. None is longer than PIECE:
 *  a page made to be slow to compare is not. */
function pieces(line: string): string[] {
  if (line.length <= PAGE_WATCH.LINE_CHARS) return [line];
  return line.split(/^[[{]/.test(line) ? /(?<=[,}\]])/ : /(?<=[.!?。！？;])\s+/).flatMap((p) => p.match(PIECE) ?? []).map((p) => p.trim()).filter(Boolean);
}
const PIECE = /[^]{1,2000}/g;

/** The lines of a page a rule looks at, and whether there is more that it does
 *  not. Null: the part is not there. `cut`: the text ends in the middle. */
export function linesOf(rule: PageRule, text: string, cut = false): { lines: string[]; cut: boolean; /** Of a part: the page goes on after it. */ full?: true } | null {
  let all = text.split('\n').map((l) => tidy(l.replace(/^- /, ''))).filter((l) => l !== '' && l !== '-');
  // Its end is cut in the middle, at another place after each change above it.
  if (cut) all = all.concat(pieces(all.pop() ?? '').slice(0, -1));
  if (rule.part === undefined) {
    const lines = [...new Set(all.flatMap(pieces))];
    return { lines: lines.slice(0, PAGE_WATCH.LINES), cut: cut || lines.length > PAGE_WATCH.LINES };
  }
  const phrase = folded(rule.part);
  const from = all.findIndex((l) => folded(l).includes(phrase));
  if (from < 0) return null;
  let left = PAGE_WATCH.PART_CHARS;
  const part = all.slice(from, from + PAGE_WATCH.PART_LINES).flatMap(pieces);
  const lines = part.filter((l) => (left -= l.length + 1) >= 0);
  const ends = lines.length < part.length || (cut && from + PAGE_WATCH.PART_LINES > all.length);
  return { lines, cut: ends, ...(ends || all.length > from + PAGE_WATCH.PART_LINES ? { full: true as const } : {}) };
}

/** A line as it is told: of a long one the LINE_CHARS around `word` or the place
 *  `at`, or its start. */
function shown(line: string, word = '', at = line.toLowerCase().indexOf(word), most = LINE_MOST): string {
  if (line.length <= most) return line;
  const from = Math.max(0, Math.min(at - most / 2, line.length - most));
  return `${from > 0 ? '\u2026' : ''}${line.slice(from, from + most)}${from + most < line.length ? '\u2026' : ''}`;
}

const LINE_MOST = PAGE_WATCH.LINE_CHARS - 2;
/** Of one with a sign before it (partDiffers), and its two dots. */
const SIGNED_MOST = LINE_MOST - 4;
/** Where a line first differs from the one of `others` that begins most like it. */
function differsAt(line: string, others: readonly string[]): number {
  let most = 0;
  for (const other of others) {
    let n = most;
    if (!other.startsWith(line.slice(0, n))) continue;
    while (n < line.length && line[n] === other[n]) n += 1;
    most = n;
  }
  return most;
}

/** The first lines that fit PAGE_WATCH.CHARS. */
function fitting(all: readonly string[], word?: string): string[] {
  return within(all.map((l) => shown(l, word)));
}
function within(told: readonly string[]): string[] {
  let left = PAGE_WATCH.CHARS;
  const end = told.findIndex((line) => (left -= line.length + 1) < 0);
  return told.slice(0, end < 0 ? told.length : end);
}

/** What is remembered of a page: the hashes of its lines with the day each was
 *  last there (those of the last look at the end, in their order) and whether the
 *  word is there, or a part's own lines. */
export interface PageBase { known?: Map<string, number>; /** How many of them the last look found. */ last?: number; part?: string[]; /** The page went on after them (linesOf). */ full?: true; word?: boolean }

const hashOf = (key: string): string => createHash('sha256').update(key).digest('base64url').slice(0, 16);
/** Whether the word is there. Not inside a longer one that ends like it
 *  ("unavailable"); what follows it may be an ending or a particle. */
function says(text: string, word: string): boolean {
  const latin = /^[\p{Script=Latin}\p{N}]/u.test(word);
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) if (!latin || !/[\p{Script=Latin}\p{N}]$/u.test(text.slice(Math.max(0, at - 2), at))) return true;
  return false;
}
const hasWord = (rule: PageRule, lines: readonly string[]): boolean => says(folded(lines.join(' ')), folded(rule.word ?? ''));
const dayOf = (at: number): number => Math.floor(at / DAY_MS);

/** New lines by what makes them the same at two looks. Of a part each has its
 *  place among the remembered lines: it comes before line `at`, or stands for
 *  line `over`, which said `was` with other numbers; `gone` are the places of
 *  lines that went. `word`: what the owner waits for, or the way back from it, which nobody
 *  is told of. */
export interface PageDifference { fresh: Map<string, { line: string; at?: number; over?: number; was?: string }>; gone: Map<number, string>; word?: 'awaited' | 'back' }

/** Longer parts are compared as one piece between what is the same at both ends. */
const MOST_CELLS = 4_000_000;

/** The pairs of places of the lines `a` and `b` have in common, in order: as
 *  many as there can be, and rather those without a number, so that of a name
 *  and its price it is the price that changed. */
function common(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const pairs: Array<[number, number]> = Array.from({ length: start }, (_, i) => [i, i]);
  const [n, m] = [a.length - start - end, b.length - start - end];
  if ((n + 1) * (m + 1) <= MOST_CELLS) {
    const most = new Uint16Array((n + 1) * (m + 1));
    const cell = (i: number, j: number): number => i * (m + 1) + j;
    for (let i = n - 1; i >= 0; i--) {
      const worth = /\d/.test(a[start + i]) ? 2 : 3;
      for (let j = m - 1; j >= 0; j--) most[cell(i, j)] = a[start + i] === b[start + j] ? most[cell(i + 1, j + 1)] + worth : Math.max(most[cell(i + 1, j)], most[cell(i, j + 1)]);
    }
    for (let i = 0, j = 0; i < n && j < m;) {
      if (a[start + i] === b[start + j]) pairs.push([start + i++, start + j++]);
      else if (most[cell(i + 1, j)] >= most[cell(i, j + 1)]) i += 1;
      else j += 1;
    }
  }
  for (let i = end; i > 0; i--) pairs.push([a.length - i, b.length - i]);
  return pairs;
}

function addTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** A line without what may be another number each time: what one line that
 *  stands for another has in common with it. */
const numberless = (line: string): string => lineKey(line).replace(/\d(?:[\d.,]*\d)?/g, '#');

/** What makes the lines `now` of the remembered `part`, each in its place. Two
 *  looks know a new line by what it says, as the lines around it may be others
 *  each time, and one that only moved by where to. */
function edits(part: readonly string[], now: readonly string[]): Pick<PageDifference, 'fresh' | 'gone'> {
  const fresh: PageDifference['fresh'] = new Map();
  const gone: PageDifference['gone'] = new Map();
  const had = new Set(part);
  const times = new Map<string, number>();
  const add = (line: string, to: { at: number } | { over: number; was: string }): void => {
    const key = had.has(line) ? `${'at' in to ? `+${to.at}` : `~${to.over}`}:${line}` : `=${line}`;
    const n = (times.get(key) ?? 0) + 1;
    times.set(key, n);
    fresh.set(`${n}${key}`, { line, ...to });
  };
  let [i, j] = [0, 0];
  for (const [toI, toJ] of [...common(part, now), [part.length, now.length]]) {
    // By what they are without numbers, the last one first.
    const old = new Map<string, number[]>();
    for (let k = toI - 1; k >= i; k--) addTo(old, numberless(part[k]), k);
    for (let k = i; k < toI; k++) gone.set(k, part[k]);
    let after = i - 1;
    const coming: string[] = [];
    const put = (at: number): void => { for (const line of coming.splice(0)) add(line, { at }); };
    for (; j < toJ; j++) {
      const same = old.get(numberless(now[j])) ?? [];
      while (same.length > 0 && same[same.length - 1] <= after) same.pop();
      const over = same.pop();
      if (over === undefined) {
        coming.push(now[j]);
        continue;
      }
      put(over);
      // The same, when the part was too long to compare line by line.
      if (part[over] !== now[j]) add(now[j], { over, was: part[over] });
      gone.delete(over);
      after = over;
    }
    put(toI);
    i = toI + 1;
    j = toJ + 1;
  }
  return { fresh, gone };
}

/** A part as it is remembered with the changes `d`, and with no other. */
export function applied(part: readonly string[], d: PageDifference): string[] {
  const before = new Map<number, string[]>();
  const instead = new Map<number, string>();
  for (const f of d.fresh.values()) {
    if (f.over !== undefined) instead.set(f.over, f.line);
    else if (f.at !== undefined) addTo(before, f.at, f.line);
  }
  return [...part, null].flatMap((line, i) => [...(before.get(i) ?? []), ...(instead.has(i) ? [instead.get(i) as string] : line === null || d.gone.has(i) ? [] : [line])]);
}

/** What is new of `lines` against what is remembered; null: nothing. `cut`:
 *  the page goes on after them. */
export function difference(rule: PageRule, base: PageBase, lines: readonly string[], cut = false): PageDifference | null {
  const fresh: PageDifference['fresh'] = new Map();
  const gone: PageDifference['gone'] = new Map();
  if (rule.part !== undefined) {
    const d = edits(base.part ?? [], lines);
    return d.fresh.size + d.gone.size > 0 ? d : null;
  }
  if (rule.word !== undefined) {
    const is = hasWord(rule, lines);
    // Past the cut it may still be there.
    if (is === base.word || (cut && !is)) return null;
    return { fresh, gone, word: is === (rule.gone !== true) ? 'awaited' : 'back' };
  }
  const keys = lines.map(lineKey);
  const hashes = keys.map(hashOf);
  const known = hashes.map((h) => base.known?.has(h) === true);
  // After the last line it knows, a cut page shows what was past the cut,
  // unless the end it had is gone: then another list stands there.
  const had = [...(base.known?.keys() ?? [])].slice(-PAGE_WATCH.END_LINES);
  const here = new Set(hashes);
  const moved = cut && had.filter((h) => !here.has(h)).length * 2 <= had.length;
  const end = moved ? known.lastIndexOf(true) : lines.length;
  lines.forEach((line, i) => { if (!known[i] && i < end) fresh.set(keys[i], { line }); });
  return fresh.size > 0 ? { fresh, gone } : null;
}

/** What two looks agree on, `b` the later one; null: nothing. */
export function agreed(a: PageDifference, b: PageDifference): PageDifference | null {
  if (a.word || b.word) return a.word === b.word ? b : null;
  // A line that one of them found elsewhere has not gone, and one that `a` still
  // found in its place is not replaced.
  const unsure = new Set([...a.fresh, ...b.fresh].flatMap(([key, f]) => (a.fresh.has(key) && b.fresh.has(key) ? [] : [f.line])));
  const away = new Set([...a.gone.keys(), ...[...a.fresh.values()].flatMap((f) => f.over ?? [])]);
  const stays = (place: number, line: string): boolean => !away.has(place) || unsure.has(line);
  const fresh: PageDifference['fresh'] = new Map();
  for (const [key, f] of b.fresh) if (a.fresh.has(key)) fresh.set(key, f.over !== undefined && stays(f.over, f.was ?? '') ? { line: f.line, at: f.over + 1 } : f);
  const gone = new Map([...b.gone].filter(([i, line]) => !stays(i, line)));
  return fresh.size + gone.size > 0 ? { fresh, gone } : null;
}

/** What is remembered after a look. `left`: a difference only it found, which
 *  the next look is to find again. */
export function remembered(rule: PageRule, had: PageBase | undefined, all: readonly string[], at: number, left?: PageDifference): PageBase {
  if (rule.part !== undefined) return { part: [...all] };
  const unsure = new Set([...(left?.fresh.values() ?? [])].map((f) => f.line));
  const lines = all.filter((l) => !unsure.has(l));
  const day = dayOf(at);
  const known = new Map(had?.known);
  const hashes = new Set(lines.map((l) => hashOf(lineKey(l))));
  for (const hash of hashes) {
    // Last seen last, so the oldest go first.
    known.delete(hash);
    known.set(hash, day);
  }
  for (const [hash, seen] of known) if (day - seen > PAGE_WATCH.KNOWN_DAYS || known.size > PAGE_WATCH.KNOWN) known.delete(hash);
  return { known, last: hashes.size, ...(rule.word === undefined ? {} : { word: hasWord(rule, all) }) };
}

/** What still counts as known at `at`: what the last look found, however long
 *  ago that was, and of what was gone by then KNOWN_DAYS. */
function inDate(base: PageBase, at: number): PageBase {
  if (!base.known) return base;
  const gone = base.known.size - (base.last ?? 0);
  return { ...base, known: new Map([...base.known].filter(([, seen], i) => i >= gone || dayOf(at) - seen <= PAGE_WATCH.KNOWN_DAYS)) };
}

// ── The state of one routine ───────────────────────────────────────────────

/** A change on its way to the bot. `dueAt` is its wake's (0: none yet, and what
 *  is new meanwhile is added to it); `handed`: that of each wake it was handed
 *  to, which stands on what their turns post; `given`: its turn has the words. */
export interface PageChange { dueAt: number; handed?: number[]; fresh: string[]; more?: number; /** One of `fresh` is not whole. */ cut?: true; /** Of a part, whole: as it was before, and is now. */ before?: string[]; now?: string[]; /** Whether the page went on after them (linesOf). */ beforeFull?: true; nowFull?: true; given?: true; tries?: number; /** The owner stopped its turn. */ stopped?: true; /** A turn had it and told nothing. */ silent?: true }

/** One change for both: each line once, the first ones when not all fit, as
 *  the later ones are still on the page. Of a part all of its new lines are kept,
 *  after those that came and are gone again, which alone `more` counts. */
function together(had: PageChange | undefined, next: PageChange): PageChange {
  if (!had) return next;
  const lines = [...new Set([...had.fresh, ...next.fresh])];
  const gone = next.now ? passedOf({ ...next, before: [], fresh: lines }) : lines;
  const fits = within(gone);
  const fresh = next.now ? [...fits, ...lines.filter((l) => !gone.includes(l))] : fits;
  const more = (had.more ?? 0) + (next.more ?? 0) + gone.length - fits.length;
  return { dueAt: 0, fresh, ...(more > 0 ? { more } : {}), ...(had.cut || next.cut ? { cut: true as const } : {}), ...(next.now ? { ...(had.before ? { before: had.before, ...(had.beforeFull ? { beforeFull: true as const } : {}) } : { before: next.before, ...(next.beforeFull ? { beforeFull: true as const } : {}) }), now: next.now, ...(next.nowFull ? { nowFull: true as const } : {}) } : {}), ...(had.tries ? { tries: had.tries } : {}), ...(had.silent ? { silent: true as const } : {}) };
}

const PUSHED = '\u2193';
/** What went from a part and what came to it, line by line: a value may stand in
 *  it more than once. A part is watched up to so many lines: when the page goes on
 *  after it, what a new line pushed past its end has not gone, and what came up
 *  into it when one went is not new. Where that cannot be told, one at the
 *  end is marked as no longer in the watched part (PUSHED). */
function partDiffers({ before = [], now = [], beforeFull, nowFull }: PageChange): { lines: string[]; /** One is not whole. */ cut: boolean } {
  const pairs = common(before, now);
  const [lastB, lastN] = pairs[pairs.length - 1] ?? [-1, -1];
  const [stayed, stands] = [new Set(pairs.map(([i]) => i)), new Set(pairs.map(([, j]) => j))];
  const went = before.map((_l, i) => i).filter((i) => !stayed.has(i) && !(nowFull && lastN === now.length - 1 && i > lastB));
  const came = now.filter((_l, j) => !stands.has(j) && !(beforeFull && lastB === before.length - 1 && j > lastN));
  // Too long to compare line by line (common).
  const [had, has] = (before.length + 1) * (now.length + 1) > MOST_CELLS ? [new Set(before), new Set(now)] : [new Set<string>(), new Set<string>()];
  const gone = went.filter((i) => !has.has(before[i]));
  const fresh = came.filter((l) => !had.has(l));
  let cut = false;
  const told = (l: string, others: () => readonly string[]): string => {
    if (l.length <= SIGNED_MOST) return l;
    cut = true;
    return shown(l, '', differsAt(l, others()), SIGNED_MOST);
  };
  const lines = [...gone.map((i) => `${nowFull && i > lastB ? PUSHED : '\u2212'} ${told(before[i], () => fresh)}`), ...fresh.map((l) => `+ ${told(l, () => gone.map((i) => before[i]))}`)];
  return { lines, cut };
}

/** What came to a part and was gone again before it was told. */
function passedOf({ fresh, before, now }: PageChange): string[] {
  return now && before ? fresh.filter((l) => !now.some((n) => shown(n) === l)) : [];
}

/** A change as lines for the owner: what is new, of a part what differs, or the
 *  word that came or went. `signed`: with + or \u2212 before each. */
function changed(c: PageChange, rule: PageRule): { all: readonly string[]; signed?: true; cut?: boolean } {
  if (c.now) {
    const { lines, cut } = partDiffers(c);
    if (lines.length > 0) return { all: [...lines, ...passedOf(c).flatMap((l) => [`+ ${l}`, `${c.nowFull ? PUSHED : '\u2212'} ${l}`])], signed: true, cut };
    // As before again: what came meanwhile.
    return { all: c.fresh.length > 0 ? c.fresh : c.now };
  }
  return { all: c.fresh.length > 0 || rule.word === undefined ? c.fresh : [`${rule.gone ? '\u2212' : '+'} ${rule.word}`] };
}
/** Those a card holds, how many more there are, and whether one is only no
 *  longer in the watched part (partDiffers). */
export interface PageLines { some: string[]; more?: number; pushed?: true; /** Not all of it is shown, here or to the bot. */ unseen?: true }
function linesOfChange(c: PageChange, rule: PageRule): PageLines {
  const { all, signed, cut } = changed(c, rule);
  const some = fitting(all);
  const more = (c.more ?? 0) + all.length - some.length;
  const unseen = more > 0 || cut === true || (c.cut === true && !c.now) || (c.now !== undefined && passedOf(c).some((l) => l.length > LINE_MOST));
  return { some, ...(more > 0 ? { more } : {}), ...(unseen ? { unseen: true as const } : {}), ...(signed && all.some((l) => l.startsWith(`${PUSHED} `)) ? { pushed: true as const } : {}) };
}
/** A change for the quiet notice of a bot that found nothing in it for the owner. */
export interface PageChangeShown extends PageLines { url: string; /** The owner waits for this word alone. */ word?: string }

interface PageState {
  rule: PageRule;
  base?: PageBase;
  /** Lines the last look found. */
  count?: number;
  lookedAt?: number;
  next: number;
  cut?: true;
  /** To be told to the owner still, in this order: on disk before it is told,
   *  and until then, each with the time that makes it the same card again. */
  say?: PageTold[];
  /** `other`: since when it is another page; told on its own, as is that it is
   *  too long: neither passes by itself. */
  failed?: { why: PageTrouble; since: number; times: number; told?: true; other?: number; otherTold?: true; longTold?: true };
  change?: PageChange;
  /** Looks in a row that found something new, and that found nothing. */
  streak: number;
  quiet: number;
  busy?: true;
  busyTold?: true;
  /** The owner was told of all the bot's pages together. */
  botTold?: true;
  /** Its wakes of the last day. */
  woke: number[];
  /** The first of two looks found this. In memory: after a quit both come again. */
  doubt?: PageDifference;
  doubtAt?: number;
  /** Where a redirect led that had to wait, and the how manieth it is. */
  via?: { url: string; hops: number; at: number };
  /** Lines (by hash) that a second look did not find once. In memory too. */
  missed?: Set<string>;
}

const sameRule = (a: PageRule, b: PageRule): boolean => a.url === b.url && a.part === b.part && a.word === b.word && a.gone === b.gone;

const VERSION = 1;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const int = (v: unknown): v is number => Number.isSafeInteger(v);

function stored(s: PageState): unknown {
  const { base, doubt: _doubt, doubtAt: _doubtAt, via: _via, missed: _missed, ...rest } = s;
  return { version: VERSION, ...rest, ...(base ? { base: { ...base, ...(base.known ? { known: [...base.known] } : {}) } } : {}) };
}

function parseState(raw: unknown): PageState | null {
  const r = raw as (Omit<PageState, 'base'> & { version?: unknown; base?: { known?: unknown; last?: unknown; part?: unknown; word?: unknown } }) | null;
  if (!r || r.version !== VERSION || typeof r.rule?.url !== 'string' || !int(r.rule.everyMs) || !int(r.next)) return null;
  const { base } = r;
  const known = Array.isArray(base?.known) ? base.known.filter((k): k is [string, number] => Array.isArray(k) && typeof k[0] === 'string' && int(k[1])) : undefined;
  const c = r.change;
  const change = c && int(c.dueAt) && strings(c.fresh) ? { dueAt: c.dueAt, ...(Array.isArray(c.handed) ? { handed: c.handed.filter(int) } : {}), fresh: c.fresh, ...(int(c.more) ? { more: c.more } : {}), ...(c.cut === true ? { cut: true as const } : {}), ...(strings(c.before) ? { before: c.before } : {}), ...(strings(c.now) ? { now: c.now } : {}), ...(c.beforeFull === true ? { beforeFull: true as const } : {}), ...(c.nowFull === true ? { nowFull: true as const } : {}), ...(c.given === true ? { given: true as const } : {}), ...(int(c.tries) ? { tries: c.tries } : {}), ...(c.stopped === true ? { stopped: true as const } : {}), ...(c.silent === true ? { silent: true as const } : {}) } : undefined;
  const f = r.failed;
  const word = typeof r.rule.word === 'string';
  return {
    rule: { url: r.rule.url, everyMs: r.rule.everyMs, ...(typeof r.rule.part === 'string' ? { part: r.rule.part } : {}), ...(typeof r.rule.word === 'string' ? { word: r.rule.word } : {}), ...(r.rule.gone === true ? { gone: true as const } : {}) },
    ...(strings(base?.part) ? { base: { part: base.part, ...((base as { full?: unknown }).full === true ? { full: true as const } : {}) } } : known && word === (typeof base?.word === 'boolean') ? { base: { known: new Map(known), ...(int(base?.last) ? { last: base.last } : {}), ...(word ? { word: base?.word === true } : {}) } } : {}),
    ...(int(r.count) ? { count: r.count } : {}),
    ...(int(r.lookedAt) ? { lookedAt: r.lookedAt } : {}),
    next: r.next,
    ...(r.cut === true ? { cut: true as const } : {}),
    ...(Array.isArray(r.say) ? { say: r.say.filter((w) => int(w?.at) && (w.kind === 'first' ? int(w.count) && strings(w.some) : w.kind === 'untold' ? typeof w.why === 'string' && strings(w.some) : w.kind === 'unreadable' ? typeof w.why === 'string' : ['busy', 'bot_busy', 'anew'].includes(w.kind))) } : {}),
    ...(f && typeof f.why === 'string' && int(f.since) && int(f.times) ? { failed: { why: f.why, since: f.since, times: f.times, ...(f.told === true ? { told: true as const } : {}), ...(int(f.other) ? { other: f.other } : {}), ...(f.otherTold === true ? { otherTold: true as const } : {}), ...(f.longTold === true ? { longTold: true as const } : {}) } } : {}),
    ...(change ? { change } : {}),
    streak: int(r.streak) ? r.streak : 0,
    quiet: int(r.quiet) ? r.quiet : 0,
    ...(r.busy === true ? { busy: true as const } : {}),
    ...(r.busyTold === true ? { busyTold: true as const } : {}),
    ...(r.botTold === true ? { botTold: true as const } : {}),
    woke: Array.isArray(r.woke) ? r.woke.filter(int) : [],
  };
}

// ── At work ────────────────────────────────────────────────────────────────

/** A routine that a page starts, as the watch needs it. */
export interface WatchedPage { id: string; botId: string; rule: PageRule; quietHours?: RoutineQuietHours; active: boolean }

/** What a wake of such a routine tells the bot. Not ok: no turn. `back`: the
 *  word is as before again by now. */
export type PageForWake = { ok: true; url: string; /** PageLines. */ unseen?: true; word?: string; gone?: true; back?: true } & Pick<PageChange, 'fresh' | 'more' | 'now'> & { /** Of a part: what went and came; how many lines of it, and of `now`, are not in it. */ differs?: string[]; differsMore?: number; nowMore?: number; /** Came since the last wake, and is gone again. */ passed?: string[] } | { ok: false };

/** What the owner is told. `at`: the same when it is told again after a quit.
 *  `untold`: a change the bot did not tell, with its lines.
 *  `first`: what the first look remembers, with some of its lines (somebody
 *  else's words); `word`: whether the word is there. */
export type PageTold = { at: number } & (
  | { kind: 'unreadable'; why: PageTrouble }
  | { kind: 'busy' | 'bot_busy' | 'anew' }
  | { kind: 'stuck'; why: RoutinePageStuck }
  | { kind: 'untold'; why: (typeof PAGE_UNTOLD)[number] } & PageLines
  | { kind: 'first'; count: number; some: string[]; cut?: true; word?: boolean });

export interface PageWatchDeps {
  /** `<wmuxDir>/factory/page-watch`. */
  dir: string;
  routines: () => readonly WatchedPage[];
  /** Routines there are that this wmux cannot read: what is kept of them stays.
   *  Null: the list cannot be read now, so nothing is deleted. */
  unparsed: () => ReadonlySet<string> | null;
  /** Whether the bot may use the web; null: not known yet. */
  allowed: (botId: string) => boolean | null;
  /** The bot's web use is switched off: the routine rests until the owner acts. */
  pause: (routineId: string) => void;
  /** Whether its bot runs at all now: not switched off, not parked. Until then a
   *  change waits. */
  mayRun?: (routineId: string) => boolean;
  /** Queue its wake `dueAt`. False: not queued. */
  fire: (routineId: string, dueAt: number) => boolean;
  /** Without `list` nothing is known of a wake, so none is made. */
  wakes: () => (WakeSinkApi & Partial<Pick<WakeQueue, 'list'>>) | null;
  /** Whether the bot posted anything to the chat in the turn of one of the wakes
   *  `dueAts` of this routine, by the cards on disk. */
  posted: (routineId: string, dueAts: readonly number[]) => boolean;
  /** To the owner, once: it cannot be read; it, or all pages of its bot
   *  together, changes too often to wake the bot each time; what was remembered
   *  of it was lost, and it began anew; or the watch fails here, as `view` says
   *  with `stuck`. */
  tell: (routineId: string, what: PageTold) => void;
  /** False: this computer has no network. */
  online?: () => boolean;
  /** Whether an address holds a stored secret. */
  secret: (url: string) => boolean;
  /** What `view` says of a routine of this bot changed. */
  counted?: (botId: string) => void;
  fetch?: typeof fetchWebPage;
  now?: () => number;
  /** False: what it asks and tells (the cards) is not up yet. */
  ready?: () => boolean;
}

const bare = (url: string): string => new URL(url).hostname.replace(/^www\./, '');
const SIGN_IN = /(?:^|[/_.-])(?:log[-_]?in|sign[-_]?in|logon|sso|auth)(?:[-_]?(?:form|page))?(?:[/_.-]|$)/i;
const silent = (why: PageTrouble): boolean => why === 'unreachable' || why === 'timeout';
const signsIn = (url: string): boolean => SIGN_IN.test(new URL(url).pathname);

export class PageWatch {
  private readonly states = new Map<string, PageState>();
  /** What is kept cannot be read now, or is a newer wmux's: left alone, and read
   *  again at each round. */
  private readonly shut = new Map<string, { why: 'kept' | 'newer'; rounds: number; told?: true }>();
  private readonly unsaved = new Set<string>();
  private readonly againAt = new Map<string, number>();
  /** Rounds in a row that failed for a routine since `since`; `on`: for so long
   *  that it was told, last at `told`. */
  private readonly stuck = new Map<string, { rounds: number; since: number; on?: true; told?: number; why?: RoutinePageStuck }>();
  /** When the owner last asked for a look (wanted). */
  private readonly askedAt = new Map<string, number>();
  /** What went wrong with them in this round. */
  private readonly why = new Map<string, RoutinePageStuck>();
  /** Their last wake was not queued: a round that only waits is no better one. */
  private readonly refused = new Set<string>();
  /** In this round they only waited for their site. */
  private readonly idle = new Set<string>();
  private readonly told = new Map<string, string>();
  /** By site: when it was asked. */
  private readonly asked = new Map<string, number[]>();
  /** Sites that did not answer when they were last asked. */
  private readonly unreached = new Set<string>();
  /** What is kept of routines that are gone is deleted. */
  private swept = false;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** Disposed of: a round that is under way asks and hands over nothing more. */
  private over = false;
  private working: Promise<void> | null = null;
  private more = false;

  constructor(private readonly deps: PageWatchDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    this.running = true;
    this.over = false;
    this.changed();
  }

  dispose(): void {
    this.running = false;
    this.over = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The routines changed: go through them now. */
  changed(): void {
    if (!this.running) return;
    if (this.working) this.more = true;
    else if (this.states.size > 0 || this.deps.routines().length > 0 || !this.swept) void this.look();
  }

  /** Look at this page at the next chance, whatever its time. False: it is not
   *  watched, or a change of it is on its way already. */
  lookNow(routineId: string): boolean {
    const s = this.states.get(routineId);
    if (!s || (s.change && s.change.dueAt > 0) || !this.find(routineId)?.active) return false;
    s.next = Math.min(s.next, this.now());
    this.askedAt.set(routineId, this.now());
    this.unsaved.add(routineId);
    this.changed();
    return true;
  }

  /** The owner takes the page as it is now: the next look remembers it as a
   *  first one does. */
  anew(routineId: string): boolean {
    const s = this.states.get(routineId);
    if (!s) return false;
    for (const key of ['base', 'count', 'lookedAt', 'cut', 'failed', 'doubt', 'via', 'missed'] as const) delete s[key];
    // What the bot did not tell is told all the same.
    if (s.say) s.say = s.say.filter((w) => w.kind === 'untold');
    s.next = this.now();
    this.unsaved.add(routineId);
    this.changed();
    return true;
  }

  view(routineId: string): RoutinePageView | undefined {
    const s = this.states.get(routineId);
    if (!s) {
      const why = this.shut.get(routineId)?.why;
      return why ? { next: 0, trouble: why } : this.stuckBy(routineId) ? { next: 0, stuck: this.stuckBy(routineId) } : undefined;
    }
    const r = this.find(routineId);
    const held = r && s.change?.dueAt === 0 ? this.held(r, s, s.change) : null;
    return {
      next: s.next,
      ...(s.lookedAt !== undefined ? { lookedAt: s.lookedAt } : {}),
      ...(s.base?.word !== undefined ? { word: s.base.word } : s.base?.known ? { lines: s.count ?? 0 } : s.base?.part ? { part: fitting(s.base.part) } : {}),
      ...(s.cut ? { cut: true as const } : {}),
      ...(s.failed ? { trouble: s.failed.why } : {}),
      ...(s.busy ? { busy: true as const } : {}),
      ...(s.change ? { waiting: true as const } : {}),
      ...(held ? { held } : {}),
      ...(this.stuckBy(routineId) ? { stuck: this.stuckBy(routineId) } : {}),
    };
  }

  private stuckBy(id: string): RoutinePageStuck | undefined {
    const is = this.stuck.get(id);
    return is?.on ? is.why ?? 'other' : undefined;
  }

  /** Whether only the first part of this page was read, as far as is known. */
  isCut(url: string): boolean {
    return [...this.states.values()].some((s) => s.rule.url === url && s.cut === true);
  }

  /** What is kept of every such routine is read, or cannot be. */
  ready(): boolean {
    return !this.running || this.deps.routines().every((r) => this.states.has(r.id) || this.shut.has(r.id));
  }

  /** The change of the wake `dueAt` of a routine, for the turn that begins. */
  forWake(routineId: string, dueAt: number): PageForWake {
    const s = this.states.get(routineId);
    const r = this.find(routineId);
    if (!s?.change || !r || s.change.dueAt !== dueAt || !sameRule(r.rule, s.rule) || this.deps.allowed(r.botId) !== true) return { ok: false };
    // Its first try posted and then failed, or the queue had to start from an older state.
    let posted: boolean;
    try {
      posted = this.posted(routineId, s.change);
    } catch (err) {
      // Not known: no turn now. The next round says what is wrong.
      console.warn(`[factory] the watched page of ${routineId}: ${String(err)}`);
      return { ok: false };
    }
    if (posted) {
      this.drop(routineId, s);
      this.changed();
      return { ok: false };
    }
    if (!s.change.given) {
      s.change.given = true;
      this.unsaved.add(routineId);
      // On disk soon, so that a wmux closed right after the turn repeats none.
      this.changed();
    }
    const { fresh, more, now } = s.change;
    const differs = now ? partDiffers(s.change).lines : [];
    const passed = passedOf(s.change);
    const [told, stands] = [fitting(differs), fitting(now ?? [])];
    return { ok: true, url: s.rule.url, ...(linesOfChange(s.change, s.rule).unseen ? { unseen: true as const } : {}), fresh: [...fresh], ...(more ? { more } : {}), ...(now ? { differs: told, ...(differs.length > told.length ? { differsMore: differs.length - told.length } : {}), now: stands, ...(now.length > stands.length ? { nowMore: now.length - stands.length } : {}), ...(passed.length > 0 ? { passed } : {}) } : {}), ...(s.rule.word !== undefined ? { word: s.rule.word } : {}), ...(s.rule.gone ? { gone: true as const } : {}), ...(s.rule.word !== undefined && s.base?.word === (s.rule.gone === true) ? { back: true as const } : {}) };
  }

  /** The change the wake `dueAt` was handed, in lines for the owner. Null: it is
   *  not kept any more. */
  shown(routineId: string, dueAt: number): PageChangeShown | null {
    const s = this.states.get(routineId);
    if (!s?.change || !(s.change.dueAt === dueAt || s.change.handed?.includes(dueAt))) return null;
    return { url: s.rule.url, ...linesOfChange(s.change, s.rule), ...(s.rule.word !== undefined ? { word: s.rule.word } : {}) };
  }

  /** The turn of the wake `dueAt` did not run, whatever an earlier try of it was
   *  given: the change is still to be told. */
  unread(routineId: string, dueAt: number): void {
    const change = this.states.get(routineId)?.change;
    if (change?.dueAt !== dueAt || !change.given) return;
    delete change.given;
    this.unsaved.add(routineId);
    this.changed();
  }

  /** The owner stopped the turn of the wake `dueAt`, and not the bot: unless it
   *  told them before, main does (settle). */
  cut(routineId: string, dueAt: number): void {
    const change = this.states.get(routineId)?.change;
    if (change?.dueAt !== dueAt) return;
    change.stopped = true;
    this.unsaved.add(routineId);
    this.changed();
  }

  private find(id: string): WatchedPage | undefined {
    return this.deps.routines().find((r) => r.id === id);
  }

  private tellReaders(): void {
    for (const r of this.deps.routines()) {
      const now = JSON.stringify(this.view(r.id) ?? null);
      if (this.told.get(r.id) === now) continue;
      this.told.set(r.id, now);
      try {
        this.deps.counted?.(r.botId);
      } catch (err) {
        console.warn(`[factory] the watched page of ${r.id} not shown: ${String(err)}`);
      }
    }
  }

  /** One round over every routine; resolves when it is done. */
  look(): Promise<void> {
    this.working ??= this.round().catch((err) => console.warn(`[factory] watched pages: ${String(err)}`)).finally(() => {
      this.working = null;
      if (!this.running) return;
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      if (this.more) {
        this.more = false;
        void this.look();
      // Also with no routine left, until what is kept of those gone is swept.
      } else if (this.deps.routines().length > 0 || !this.swept) {
        this.timer = setTimeout(() => { void this.look(); }, this.up() ? PAGE_WATCH.TICK_MS : PAGE_WATCH.START_MS);
        this.timer.unref?.();
      }
      this.tellReaders();
    });
    return this.working;
  }

  private up(): boolean {
    return this.deps.ready?.() !== false;
  }

  private async round(): Promise<void> {
    if (!this.up()) return;
    const all = this.deps.routines();
    await this.alone('routines that are gone', () => this.forget(new Set(all.map((r) => r.id))));
    for (const [site, times] of this.asked) if (!times.some((t) => this.lately(t))) this.asked.delete(site);
    const failed = new Set<string>();
    this.idle.clear();
    this.why.clear();
    // Read before anything else: a wake that waits needs its words.
    for (const r of all) if (!await this.alone(r.id, () => this.stateOf(r))) failed.add(r.id);
    // Who waits longest goes first: a site answers only so many an hour.
    const inTurn = all.map((r) => r.id).sort((a, b) => (this.states.get(a)?.next ?? 0) - (this.states.get(b)?.next ?? 0));
    for (const id of inTurn) {
      if (!await this.alone(id, () => this.turnOf(id))) failed.add(id);
      if (!await this.save(id)) {
        this.why.set(id, 'save');
        failed.add(id);
      } else if (!await this.alone(id, () => this.sayAll(id))) failed.add(id);
      await this.alone(id, async () => this.wentOn(id, !failed.has(id)));
    }
  }

  /** Tell what is to be told, now that it is on disk. What could not be told
   *  stays, and is told at the next round under the same key. */
  private async sayAll(id: string): Promise<void> {
    const s = this.states.get(id);
    if (!s?.say || !this.find(id)) return;
    try {
      while (s.say.length > 0) {
        this.tell(id, s.say[0]);
        s.say.shift();
        this.unsaved.add(id);
      }
      delete s.say;
    } finally {
      await this.save(id);
    }
  }

  private tell(id: string, what: PageTold): void {
    try {
      this.deps.tell(id, what);
    } catch (err) {
      this.why.set(id, 'cards');
      throw err;
    }
  }

  private toSay(id: string, s: PageState, what: PageTold): void {
    s.say = [...(s.say ?? []), what];
    this.unsaved.add(id);
  }

  /** What goes wrong with one routine is not in the way of the others. False:
   *  it did. */
  private async alone(id: string, work: () => Promise<void>): Promise<boolean> {
    if (this.over) return true;
    try {
      await work();
      return true;
    } catch (err) {
      console.warn(`[factory] the watched page of ${id}: ${String(err)}`);
      return false;
    }
  }

  /** A watch that fails round after round would be silent for ever. Told once,
   *  and again only when it went on for a day in between. */
  private wentOn(id: string, did: boolean): void {
    if (this.over || !this.find(id)) return;
    const was = this.stuck.get(id);
    const now = this.now();
    if (did) {
      if (!was || this.refused.has(id) || this.idle.has(id)) return;
      if (was.told === undefined || Math.abs(now - was.told) >= DAY_MS) this.stuck.delete(id);
      else this.stuck.set(id, { rounds: 0, since: now, told: was.told });
      return;
    }
    const is = { ...was, ...(was && was.rounds > 0 ? { rounds: was.rounds + 1, since: was.since } : { rounds: 1, since: now }), why: this.why.get(id) ?? 'other' as const };
    this.stuck.set(id, is);
    // Rounds may follow each other at once.
    if (!is.on && (is.rounds < PAGE_WATCH.TELL_AFTER || Math.abs(now - is.since) < (PAGE_WATCH.TELL_AFTER - 1) * PAGE_WATCH.TICK_MS)) return;
    is.on = true;
    if (is.told === undefined) this.deps.tell(id, { kind: 'stuck', at: is.since, why: is.why });
    is.told = now;
  }

  private async turnOf(id: string): Promise<void> {
    const s = this.states.get(id);
    const r = this.find(id);
    if (s && r) this.settle(r, s);
    if (!s || !r?.active) return;
    const allowed = this.deps.allowed(r.botId);
    if (allowed === false) this.deps.pause(id);
    else if (allowed && (this.wanted(id, s) || !(r.quietHours && inQuietHours(r.quietHours, this.now())))) {
      if (!(s.change && s.change.dueAt > 0) && this.due(s)) await this.lookAt(id, s);
      await this.hand(id, s);
    }
  }

  /** The owner asked for a look just now: they are there, whatever the hour, until
   *  it was made and told, which a busy site can put off. */
  private wanted(id: string, s: PageState): boolean {
    const asked = this.askedAt.get(id) ?? -Infinity;
    const ago = this.now() - asked;
    const over = (s.lookedAt ?? 0) > asked && !s.doubt && !s.via && !s.change;
    // What is found later is none of it.
    if (over) this.askedAt.delete(id);
    return ago >= 0 && ago < PAGE_WATCH.ASKED_MS && !over;
  }

  /** Whether its next look has come; further off than it was ever set, the
   *  clock was set back since. */
  private due(s: PageState): boolean {
    return s.next <= this.now() || s.next > this.now() + Math.max(s.rule.everyMs, DAY_MS);
  }

  /** The routine as it is now, when it is still watched for what `s` is of. */
  private current(id: string, s: PageState): WatchedPage | undefined {
    const r = this.find(id);
    return !this.over && this.states.get(id) === s && r?.active && sameRule(r.rule, s.rule) ? r : undefined;
  }

  private lately(t: number): boolean {
    return t > this.now() - 3_600_000 && t <= this.now();
  }

  /** Whether this site may be asked now; if so, it counts as asked. */
  private take(site: string): boolean {
    const now = this.now();
    const times = (this.asked.get(site) ?? []).filter((t) => this.lately(t));
    this.asked.set(site, times);
    if (times.length >= PAGE_WATCH.HOST_PER_HOUR || times.some((t) => now - t < PAGE_WATCH.HOST_GAP_MS)) return false;
    times.push(now);
    return true;
  }

  private async lookAt(id: string, s: PageState): Promise<void> {
    const url = webAddress(s.rule.url);
    let why: PageTrouble | null = !url || this.deps.secret(url) ? 'address' : null;
    if (url && !why) {
      const age = s.via ? this.now() - s.via.at : 0;
      if (age < 0 || age > PAGE_WATCH.VIA_MS) delete s.via;
      const { url: from, hops } = s.via ?? { url, hops: 0 };
      if (!this.take(bare(from))) {
        this.idle.add(id);
        return;
      }
      delete s.via;
      let followed = hops;
      let waits: string | undefined;
      const mayFollow = (next: string): boolean => {
        if (!sameSite(url, next) || this.deps.secret(next)) return false;
        followed += 1;
        if (this.take(bare(next))) return true;
        waits = next;
        return false;
      };
      const got = await (this.deps.fetch ?? fetchWebPage)(from, { text: PAGE_WATCH.TEXT, mayFollow });
      if (!got.ok && silent(got.code)) this.unreached.add(bare(url));
      else this.unreached.delete(bare(url));
      // Changed, paused or deleted while the site answered.
      if (!this.current(id, s)) return;
      if (waits !== undefined && followed <= WEB_PAGE_LIMITS.REDIRECTS) {
        // Due still: it goes on there as soon as the site may be asked again.
        s.via = { url: waits, hops: followed, at: this.now() };
        return;
      }
      if (waits !== undefined) why = 'redirects';
      else if (!got.ok) why = got.code;
      else if (signsIn(got.page.url) && !signsIn(url)) why = 'sign_in';
      else if (got.page.scripted) why = 'scripts';
      else {
        const before = s.failed;
        try {
          if (s.base) s.base = inDate(s.base, this.now());
          const seen = linesOf(s.rule, got.page.text, got.page.cut);
          if (!seen) why = 'no_part';
          // An empty answer is no page whose words all went.
          else if (seen.lines.length === 0) why = 'scripts';
          // Gone from it, or past the cut: nobody could say.
          else if (seen.cut && s.rule.gone && s.rule.word !== undefined && s.rule.part === undefined) {
            why = 'long';
            s.cut = true;
          }
          else if (this.another(s, seen.lines)) why = 'replaced';
          else {
            const had = s.base;
            this.read(id, s, seen.lines, seen.cut, seen.full === true);
            if (s.base?.part && s.base !== had) s.base = { part: s.base.part, ...(seen.full ? { full: true as const } : {}) };
          }
        } catch (err) {
          console.warn(`[factory] the watched page of ${id} not understood: ${String(err)}`);
          why = 'not_text';
          if (before) s.failed = before;
        }
      }
    }
    this.unsaved.add(id);
    if (why) this.failed(id, s, why);
  }

  /** It is another page at the same address, for maintenance or for good: no
   *  line of it is as it was. A word whose going is waited for goes only from the
   *  page it stood on, so about half of what the last look found must still be
   *  there. Not asked of new lines: below the same menu a list may be all new, and
   *  is news. Nor of a word whose coming is waited for: it goes with its news, and
   *  nobody is told of that. */
  private another(s: PageState, lines: readonly string[]): boolean {
    const { base } = s;
    if (!base?.known || (s.count ?? 0) < PAGE_WATCH.FEW_LINES) return false;
    const here = new Set(lines.map((l) => hashOf(lineKey(l))));
    if (s.rule.gone && base.word === true && !hasWord(s.rule, lines)) {
      const last = [...base.known.keys()].slice(-(base.last ?? 1));
      return last.filter((h) => here.has(h)).length * 2 < last.length;
    }
    return ![...here].some((h) => base.known?.has(h));
  }

  /** No site that is watched answered when it was last asked. With one site
   *  only, that says nothing of this computer. */
  private offline(): boolean {
    if (this.deps.online?.() === false) return true;
    const sites = new Set(this.deps.routines().flatMap((r) => (r.active ? webAddress(r.rule.url) ?? [] : [])).map(bare));
    return sites.size > 1 && [...sites].every((site) => this.unreached.has(site));
  }

  private failed(id: string, s: PageState, why: PageTrouble): void {
    const now = this.now();
    const was = s.failed;
    const since = Math.min(was?.since ?? now, now);
    // At the first look the address may be mistyped, whatever the other sites do.
    const offline = (): boolean => (s.base ? this.offline() : this.deps.online?.() === false);
    const counts = !(silent(why) && now - since < PAGE_WATCH.OFFLINE_MS && offline());
    const other = why === 'replaced' ? Math.min(was?.other ?? now, now) : was?.other;
    const f: NonNullable<PageState['failed']> = { ...was, why, since, times: (was?.times ?? 0) + (counts ? 1 : 0), ...(other !== undefined ? { other } : {}) };
    s.failed = f;
    delete s.doubt;
    s.next = now + (counts ? Math.min(DAY_MS, PAGE_WATCH.RETRY_MS * 2 ** Math.min(f.times - 1, 10)) : PAGE_WATCH.RETRY_MS);
    if (!counts) return;
    if (why === 'replaced') {
      if (f.otherTold || now - (other ?? now) < DAY_MS) return;
      this.toSay(id, s, { kind: 'unreadable', why, at: other ?? since });
      f.otherTold = true;
    } else {
      // At the very first look the owner is still there to mend the address.
      const mark = why === 'long' ? 'longTold' : 'told';
      if (f[mark] || (s.base && (f.times < PAGE_WATCH.TELL_AFTER || now - since < DAY_MS))) return;
      this.toSay(id, s, { kind: 'unreadable', why, at: since });
      f[mark] = true;
    }
  }

  private read(id: string, s: PageState, lines: string[], cut: boolean, full: boolean): void {
    const now = this.now();
    delete s.failed;
    // It can be read again before that could be told.
    if (s.say) s.say = s.say.filter((w) => w.kind !== 'unreadable');
    s.lookedAt = now;
    s.count = lines.length;
    if (cut) s.cut = true;
    else delete s.cut;
    s.next = now + s.rule.everyMs;
    if (!s.base) {
      s.base = remembered(s.rule, undefined, lines, now);
      const word = folded(s.rule.word ?? '');
      const there = s.base.word === true ? lines.filter((l) => says(folded(l), word)).slice(0, 3) : [];
      // From all over the page: its menu comes first.
      const step = Math.max(1, lines.length / PAGE_WATCH.SHOWN);
      const some = s.rule.part !== undefined ? lines : there.length > 0 ? there : lines.filter((_l, i) => Math.floor(i / step) > Math.floor((i - 1) / step));
      this.toSay(id, s, { kind: 'first', at: now, count: lines.length, some: fitting(some, word), ...(cut ? { cut: true as const } : {}), ...(s.base.word !== undefined ? { word: s.base.word } : {}) });
      return;
    }
    const found = difference(s.rule, s.base, lines, cut);
    const { doubt, doubtAt = now } = s;
    delete s.doubt;
    if (!found) {
      this.calm(s);
      // A word that is not there may be past the cut.
      const { word } = s.base;
      s.base = { ...remembered(s.rule, s.base, lines, now), ...(word !== undefined ? { word } : {}) };
      return;
    }
    // A look the owner asked for may come sooner than the second one.
    const early = doubt !== undefined && now >= doubtAt && now - doubtAt < PAGE_WATCH.CONFIRM_MS;
    if (!doubt || early || now < doubtAt) {
      s.doubt = early ? doubt : found;
      s.doubtAt = early ? doubtAt : now;
      s.next = s.doubtAt + PAGE_WATCH.CONFIRM_MS;
      return;
    }
    const sure = agreed(doubt, found);
    if (!sure) {
      // A counter, which is another one each time.
      this.calm(s);
      // What only the second look found may be news: the next look says.
      if (s.base.known) s.base = { ...s.base, known: this.passedBy(s, s.base.known, doubt, now) };
      return;
    }
    s.quiet = 0;
    if (sure.word !== 'back') {
      s.change = together(s.change, this.changeOf(s, sure, lines, full));
      s.streak += 1;
      if (s.streak > PAGE_WATCH.BUSY_LOOKS && s.rule.everyMs < PAGE_WATCH.BUSY_EVERY_MS) s.busy = true;
    }
    const left: PageDifference = { fresh: new Map([...found.fresh].filter(([key]) => !sure.fresh.has(key))), gone: new Map() };
    s.base = s.base.part ? { part: applied(s.base.part, sure) } : remembered(s.rule, s.base, lines, now, left);
  }

  /** Nothing new at this look. */
  private calm(s: PageState): void {
    s.quiet += 1;
    if (s.busy && s.quiet < PAGE_WATCH.QUIET_LOOKS) return;
    s.streak = 0;
    delete s.busy;
  }

  /** What came and went twice is known from now on, as the next advertisement
   *  is. Once may have been news, and an older copy of the page after it. */
  private passedBy(s: PageState, known: ReadonlyMap<string, number>, doubt: PageDifference, now: number): Map<string, number> {
    const missed = s.missed ??= new Set();
    const twice: Array<[string, number]> = [];
    for (const key of doubt.fresh.keys()) {
      const hash = hashOf(key);
      if (missed.delete(hash)) twice.push([hash, dayOf(now)]);
      else missed.add(hash);
    }
    if (missed.size > PAGE_WATCH.KNOWN) missed.clear();
    // Before the lines of the last look, which stand at the end.
    return new Map([...twice, ...known]);
  }

  private changeOf(s: PageState, sure: PageDifference, lines: readonly string[], full: boolean): PageChange {
    if (sure.word) {
      const word = folded(s.rule.word ?? '');
      return { dueAt: 0, fresh: s.rule.gone ? [] : fitting(lines.filter((l) => says(folded(l), word)).slice(0, 3), word) };
    }
    const all = [...sure.fresh.values()].map((f) => f.line);
    const fresh = s.rule.part === undefined ? fitting(all) : all.map((l) => shown(l));
    return { dueAt: 0, fresh, ...(all.length > fresh.length ? { more: all.length - fresh.length } : {}), ...(all.some((l) => l.length > LINE_MOST) ? { cut: true as const } : {}), ...(s.rule.part !== undefined ? { before: [...(s.base?.part ?? [])], now: [...lines], ...(s.base?.full ? { beforeFull: true as const } : {}), ...(full ? { nowFull: true as const } : {}) } : {}) };
  }

  private wakeOf(r: WatchedPage, dueAt: number): WakeItem | undefined {
    return this.deps.wakes()?.list?.({ botId: r.botId }).filter((w) => w.reason.kind === 'routine' && w.reason.routineId === r.id && w.reason.dueAt === dueAt).pop();
  }

  /** A change that was told goes, also while the routine is paused or it is
   *  quiet. */
  private settle(r: WatchedPage, s: PageState): void {
    const { change } = s;
    if (!change?.handed || !this.deps.wakes()?.list) return;
    const wake = this.wakeOf(r, change.dueAt);
    if (wake && (wake.state === 'queued' || wake.state === 'running' || wake.state === 'parked')) return;
    if (this.posted(r.id, change)) {
      this.drop(r.id, s);
      return;
    }
    // Its turn ended, and nothing of it reached the owner: once more, then main
    // tells them.
    const silent = change.given === true && wake?.state === 'done';
    if (!change.stopped && !silent) return;
    if (change.stopped || change.silent) {
      this.toSay(r.id, s, { kind: 'untold', at: change.dueAt, why: change.stopped ? 'stopped' : 'silent', ...linesOfChange(change, s.rule) });
      this.drop(r.id, s);
    } else {
      change.silent = true;
      delete change.given;
      this.unsaved.add(r.id);
    }
  }

  private posted(id: string, change: PageChange): boolean {
    try {
      return change.handed !== undefined && change.handed.length > 0 && this.deps.posted(id, change.handed);
    } catch (err) {
      this.why.set(id, 'cards');
      throw err;
    }
  }

  private drop(id: string, s: PageState): void {
    delete s.change;
    this.againAt.delete(id);
    this.refused.delete(id);
    this.unsaved.add(id);
  }

  /** Its wakes of the last day. */
  private woke(s: PageState): number[] {
    return s.woke.filter((t) => t <= this.now() && this.now() - t < DAY_MS);
  }

  /** Whether its next wake has to wait, and for what. */
  private held(r: WatchedPage, s: PageState, change: PageChange): 'page' | 'bot' | null {
    const own = this.woke(s).length;
    if (own >= PAGE_WATCH.WAKES_A_DAY || (s.busy && change.dueAt === 0 && own > 0)) return 'page';
    return this.ofBot(r.botId).reduce((n, x) => n + this.woke(x).length, 0) >= PAGE_WATCH.BOT_WAKES_A_DAY ? 'bot' : null;
  }

  private ofBot(botId: string): PageState[] {
    return this.deps.routines().flatMap((r) => (r.botId === botId ? this.states.get(r.id) ?? [] : []));
  }

  /** Hand the change over, unless it is on its way. */
  private async hand(id: string, s: PageState): Promise<void> {
    const r = this.current(id, s);
    if (!s.change || !r || !this.deps.wakes()?.list) return;
    const wake = s.change.dueAt > 0 ? this.wakeOf(r, s.change.dueAt) : undefined;
    if (wake && (wake.state === 'queued' || wake.state === 'running' || wake.state === 'parked')) return;
    const again = this.againAt.get(id);
    if (again !== undefined && again > this.now() && again <= this.now() + DAY_MS) return;
    const { given: _given, tries = 0, handed = [], ...change } = s.change;
    const held = this.held(r, s, s.change);
    // Switched off or parked: no try of it, so nothing is counted or put off.
    if (!held && this.deps.mayRun?.(id) === false) return;
    if (held) {
      // Looks go on meanwhile, and what they find is added to it. Until then a
      // turn it was handed to may still tell it.
      if (change.dueAt > 0) {
        s.change = { ...change, dueAt: 0, handed, tries };
        this.unsaved.add(id);
      }
      if (held === 'page' ? s.busyTold : this.ofBot(r.botId).some((x) => x.botTold)) return;
      this.toSay(id, s, { kind: held === 'page' ? 'busy' : 'bot_busy', at: this.now() });
      if (held === 'page') s.busyTold = true;
      else s.botTold = true;
      this.unsaved.add(id);
      return;
    }
    // No two of its wakes have one time, also when the clock was set back.
    const dueAt = this.now() + (s.change.dueAt === this.now() ? 1 : 0);
    const was = s.change;
    s.change = { ...change, dueAt, handed: [...handed, dueAt].slice(-PAGE_WATCH.HANDED), tries: tries + 1 };
    // Counted before it is queued: a quit in between counts one too many, never one too few.
    s.woke = [...this.woke(s), dueAt];
    this.againAt.set(id, this.now() + Math.min(DAY_MS, PAGE_WATCH.AGAIN_MS * 2 ** Math.min(tries, 10)));
    this.unsaved.add(id);
    // On disk first. Nothing waits between the last check and the wake.
    const ready = await this.save(id) && this.current(id, s) !== undefined && this.deps.allowed(r.botId) === true && this.deps.mayRun?.(id) !== false;
    let queued = false;
    try {
      queued = ready && this.deps.fire(id, dueAt);
    } finally {
      if (!queued) {
        s.woke = s.woke.filter((t) => t !== dueAt);
        this.unsaved.add(id);
      }
      if (queued) this.refused.delete(id);
      else if (ready) this.refused.add(id);
      else if (s.change?.dueAt === dueAt) {
        // It was not even tried.
        s.change = was;
        if (again === undefined) this.againAt.delete(id);
        else this.againAt.set(id, again);
      }
    }
    if (ready && !queued) {
      this.why.set(id, 'queue');
      throw new Error('its wake was not queued');
    }
  }

  // ── The routines' files ──

  private file(id: string): string {
    return path.join(this.deps.dir, `${id}.json`);
  }

  /** Read it once; begun anew when what is watched is another thing now. */
  private async stateOf(r: WatchedPage): Promise<void> {
    let s = this.states.get(r.id) ?? null;
    let lost = false;
    if (!s) {
      let refused = false;
      const raw = await atomicReadJSON<{ version?: unknown }>(this.file(r.id), { onUnreadable: () => { refused = true; } });
      const why = typeof raw?.version === 'number' && raw.version > VERSION ? 'newer' : !raw && refused ? 'kept' : null;
      if (why) {
        const was = this.shut.get(r.id);
        const shut: { why: 'kept' | 'newer'; rounds: number; told?: true } = was?.why === why ? { ...was, rounds: was.rounds + 1 } : { why, rounds: 1 };
        this.shut.set(r.id, shut);
        // Not for a moment's trouble.
        // As of that file, so that it is said once and not after each start.
        if (shut.rounds < PAGE_WATCH.TELL_AFTER || shut.told) return;
        this.deps.tell(r.id, { kind: 'unreadable', why, at: await fs.promises.stat(this.file(r.id)).then((f) => Math.floor(f.mtimeMs), () => 0) });
        shut.told = true;
        return;
      }
      this.shut.delete(r.id);
      s = parseState(raw);
      // There was something, and nothing to compare the page with comes of it.
      if (s ? s.lookedAt !== undefined && !s.base : raw !== null || await this.leftOver(r.id)) lost = true;
      if (lost && s) {
        delete s.lookedAt;
        this.unsaved.add(r.id);
      }
    }
    if (!s || !sameRule(s.rule, r.rule)) {
      s = { rule: { ...r.rule }, next: this.now(), streak: 0, quiet: 0, woke: s?.woke ?? [], ...(s?.botTold ? { botTold: true as const } : {}) };
      this.againAt.delete(r.id);
      this.refused.delete(r.id);
      this.unsaved.add(r.id);
    } else if (s.rule.everyMs !== r.rule.everyMs) {
      s.next = Math.min(s.next, (s.lookedAt ?? this.now()) + r.rule.everyMs);
      s.rule = { ...r.rule };
      this.unsaved.add(r.id);
    }
    this.states.set(r.id, s);
    if (lost) this.toSay(r.id, s, { kind: 'anew', at: this.now() });
  }

  private async leftOver(id: string): Promise<boolean> {
    const there = await Promise.all([this.file(id), `${this.file(id)}.bak`].map((p) => fs.promises.access(p).then(() => true, () => false)));
    return there.includes(true);
  }

  /** False: it is not on disk; tried again at the next round. */
  private async save(id: string): Promise<boolean> {
    const s = this.states.get(id);
    if (!s || !this.unsaved.has(id)) return true;
    this.unsaved.delete(id);
    try {
      await fs.promises.mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
      await atomicWriteJSON(this.file(id), stored(s), { durable: true });
      return true;
    } catch (err) {
      this.unsaved.add(id);
      console.warn(`[factory] the watched page of ${id} not saved: ${String(err)}`);
      return false;
    }
  }

  /** Routines that are gone take what is kept of their page with them, also the
   *  copies of a broken file. Gone through at the start, and when one goes. */
  private async forget(ids: ReadonlySet<string>): Promise<void> {
    for (const id of [...this.states.keys(), ...this.shut.keys(), ...this.stuck.keys()]) {
      if (ids.has(id)) continue;
      for (const m of [this.states, this.shut, this.unsaved, this.againAt, this.refused, this.idle, this.stuck, this.why, this.askedAt, this.told]) m.delete(id);
      this.swept = false;
    }
    if (this.swept) return;
    const unparsed = this.deps.unparsed();
    if (!unparsed) return;
    this.swept = true;
    for (const dir of [this.deps.dir, path.join(this.deps.dir, 'corrupted')]) {
      for (const name of await fs.promises.readdir(dir).catch(() => [] as string[])) {
        const id = name.split('.')[0];
        if (ROUTINE_ID_RE.test(id) && !ids.has(id) && !unparsed.has(id)) await fs.promises.rm(path.join(dir, name), { force: true }).catch(() => { this.swept = false; });
      }
    }
  }
}

let current: PageWatch | null = null;
export function setPageWatch(watch: PageWatch | null): void {
  current = watch;
}
/** What changed for the run of a page (PageWatch.shown), or null. */
export function pageChangeShown(routineId: string, dueAt: number): PageChangeShown | null {
  return current?.shown(routineId, dueAt) ?? null;
}
/** A restored wake may start: the change it is for is read. */
export function pageWatchReady(): boolean {
  return current?.ready() ?? true;
}
