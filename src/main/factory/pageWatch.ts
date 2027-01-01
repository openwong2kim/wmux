// ─── A web page that starts a routine when it changes ──────────────────────
//
// The owner names one address; wmux opens it by itself, every so often, and
// wakes the bot only when something is new there. No model is asked, and
// nothing is said, while nothing changed. Rules:
//   - a look goes out as web_read's does (webPage.ts): https, public addresses
//     only, no cookies, no sign-in. A redirect is followed on the same site
//     only, and no address that holds a stored secret is opened;
//   - one look at a time, and per site HOST_GAP_MS apart and HOST_PER_HOUR an
//     hour at most, over every bot;
//   - what counts (PageRule): a line that was not there before, where dates,
//     times and plain numbers do not count unless the line has a price or a
//     percentage; the PART_LINES lines from a phrase on, compared exactly; or a
//     word that comes, or goes. Of a page that is cut, what only moved in from
//     past the cut is not new;
//   - the first look only remembers. A difference counts once a second look
//     CONFIRM_MS later finds it too: an advertisement or a counter is another
//     one by then. What only the second look found is left for the next one;
//   - a page that is new look after look wakes the bot once a day, and the
//     owner is told once;
//   - a page that cannot be read is tried less and less often, and said once.
//     One that only says something with scripts counts as such, else it would
//     stay silent for ever;
//   - a change is on disk before its wake is queued and goes when that wake's
//     turn is done, or the owner cut it, so a crash repeats one and never loses
//     one. A wake that ended without telling it comes again, later each time.
//     Until then the page is not looked at;
//   - what the page says is somebody else's words: they stand in the wake's
//     prompt, fenced, and in the routine's file here.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicReadJSON, atomicWriteJSON } from '../../daemon/util/atomicWrite';
import { ROUTINE_ID_RE, type RoutineQuietHours } from '../../shared/botRoutine';
import { withoutHiddenText } from '../../shared/botTextScan';
import { inQuietHours } from './routines';
import type { WakeSinkApi } from './triggerEngine';
import type { WakeQueue } from './wakeQueue';
import type { WakeItem } from '../../shared/wake';
import { fetchWebPage, webAddress, type WebPageCode } from './webPage';

const DAY_MS = 24 * 3_600_000;

export const PAGE_WATCH = Object.freeze({
  /** The routines are gone through this often; no request goes out for that. */
  TICK_MS: 30_000,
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
  /** New at so many looks in a row: it changes all the time. */
  BUSY_LOOKS: 5,
  /** A routine that looks less often than this wakes its bot rarely anyway. */
  BUSY_EVERY_MS: 12 * 3_600_000,
  QUIET_LOOKS: 3,
  /** The first wait after a look that failed; doubled up to a day. */
  RETRY_MS: 15 * 60_000,
  TELL_AFTER: 3,
  /** A change that was not told is handed over again after this; doubled each
   *  time, up to a day. */
  AGAIN_MS: 5 * 60_000,
});

/** What the owner has watched. `part`: a phrase on the page. `word`: it comes,
 *  or with `gone` it goes. */
export interface PageRule { url: string; everyMs: number; part?: string; word?: string; gone?: true }

/** Why a page cannot be read: as webPage.ts says, or: it says nothing without
 *  scripts, the part is not on it, its address holds a stored secret, or what
 *  is kept of it here cannot be read, or is a newer wmux's. */
export type PageTrouble = WebPageCode | 'scripts' | 'no_part' | 'address' | 'kept' | 'newer';

// ── What counts as changed (pure) ──────────────────────────────────────────

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
/** Not of a line with a price: "$15 may change" has no date. */
const DATE_IN_WORDS = new RegExp(`\\b(?:${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH})(?:,?\\s+(?:19|20)\\d\\d)?\\b`, 'gi');
const DATES_AND_TIMES: readonly RegExp[] = [
  /(?:19|20)\d\d\s?[-./]\s?\d{1,2}\s?[-./]\s?\d{1,2}(?:T(?=\d))?/g,
  /(?:19|20)\d\d\s?[년年]\s?(?:\d{1,2}\s?[월月]\s?(?:\d{1,2}\s?[일日])?)?/g,
  /\b\d{1,2}[-./]\d{1,2}[-./](?:19|20)?\d\d\b/g,
  /\d{1,2}\s?[월月]\s?\d{1,2}\s?[일日]/g,
  /(?:오전|오후|上午|下午)?\s?\d{1,2}:\d\d(?::\d\d)?(?:\s?[ap]\.?m\b\.?)?/gi,
  /(?:오전|오후)?\s?\d{1,2}시(?:\s?\d{1,2}분)?(?!간)/g,
  /\d{1,4}\s?(?:초|분|시간|일|주|개월|달|년)\s?전|방금(?:\s?전)?/g,
  /\b(?:\d{1,4}|an?)\s+(?:second|minute|min|hour|day|week|month|year)s?\s+ago\b|\bjust now\b|\b(?:today|yesterday)\b/gi,
  /오늘|어제|今天|昨天/g,
];
const DAY = '(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|[월화수목금토일]요일|(?:周|星期)[一二三四五六日天])';
/** A day of the week beside a date. */
const DAY_OF_DATE: readonly RegExp[] = [new RegExp(`\\b${DAY}[,.]?\\s*~`, 'gi'), new RegExp(`~\\s*(?:[(（]\\s*(?:${DAY}|[월화수목금토일一二三四五六日])\\s*[)）]|,?\\s*${DAY})`, 'gi')];
const CODES = 'usd|eur|krw|pln|jpy|cny|gbp|chf|cad|aud|nzd|sek|nok|dkk|czk|huf|inr|hkd|twd|sgd|brl|try|uah|rub|kr|won';
const PRICE = new RegExp(`[\\p{Sc}%‰]|\\d\\s?(?:[십백천만억十百千万萬億亿]\\s?){0,6}(?:원|円|元|zł|percent\\b|퍼센트|(?:${CODES})\\b)|\\b(?:${CODES})\\s?\\d`, 'iu');

/** A line as it is compared: its dates and times, and its numbers when it
 *  names no price or percentage, are all the same. */
export function lineKey(line: string): string {
  const price = PRICE.test(line);
  const dated = [...DATES_AND_TIMES, ...(price ? [] : [DATE_IN_WORDS])].reduce((t, re) => t.replace(re, ' ~ '), line);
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
export function linesOf(rule: PageRule, text: string, cut = false): { lines: string[]; cut: boolean } | null {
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
  return { lines, cut: lines.length < part.length || (cut && from + PAGE_WATCH.PART_LINES > all.length) };
}

/** A line as it is told: of a long one the LINE_CHARS around `word`, or its
 *  start. */
function shown(line: string, word = ''): string {
  const most = PAGE_WATCH.LINE_CHARS - 2;
  if (line.length <= most) return line;
  const from = Math.max(0, Math.min(line.toLowerCase().indexOf(word) - most / 2, line.length - most));
  return `${from > 0 ? '\u2026' : ''}${line.slice(from, from + most)}${from + most < line.length ? '\u2026' : ''}`;
}

/** The first lines that fit PAGE_WATCH.CHARS. */
function fitting(all: readonly string[], word?: string): string[] {
  let left = PAGE_WATCH.CHARS;
  const out: string[] = [];
  for (const line of all.map((l) => shown(l, word))) {
    if ((left -= line.length + 1) < 0) break;
    out.push(line);
  }
  return out;
}

/** What is remembered of a page: the hashes of its lines with the day each was
 *  last there, a part's own lines, or whether the word is there. */
export interface PageBase { known?: Map<string, number>; part?: string[]; word?: boolean }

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

/** New lines by what makes them the same at two looks, and lines that went.
 *  `swap`: it stands for one whose numbers were others. `word`: what the owner
 *  waits for, or the way back from it, which nobody is told of. */
export interface PageDifference { fresh: Map<string, { line: string; swap?: true }>; gone: Set<string>; word?: 'awaited' | 'back' }

/** `a` without `b`, each line as often as it is there. */
function without(a: readonly string[], b: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const l of b) left.set(l, (left.get(l) ?? 0) + 1);
  return a.filter((l) => {
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    return n === 0;
  });
}

/** What is new of `lines` against what is remembered; null: nothing. `cut`:
 *  the page goes on after them. */
export function difference(rule: PageRule, base: PageBase, lines: readonly string[], cut = false): PageDifference | null {
  const fresh: PageDifference['fresh'] = new Map();
  const gone = new Set<string>();
  if (rule.word !== undefined) {
    const is = hasWord(rule, lines);
    // Past the cut it may still be there.
    if (is === base.word || (cut && !is)) return null;
    return { fresh, gone, word: is === (rule.gone !== true) ? 'awaited' : 'back' };
  }
  if (rule.part === undefined) {
    const keys = lines.map(lineKey);
    const known = keys.map((k) => base.known?.has(hashOf(k)) === true);
    // After the last line it knows, a cut page shows what was past the cut.
    const end = cut ? known.lastIndexOf(true) : lines.length;
    lines.forEach((line, i) => { if (!known[i] && i < end) fresh.set(keys[i], { line }); });
  } else {
    const came = without(lines, base.part ?? []);
    const swaps = new Map<string, number>();
    for (const l of came) swaps.set(lineKey(l), (swaps.get(lineKey(l)) ?? 0) + 1);
    const hadKeys = new Set((base.part ?? []).map(lineKey));
    // Of a line whose numbers changed, they must be the same at both looks.
    for (const line of came) hadKeys.has(lineKey(line)) ? fresh.set(line, { line, swap: true }) : fresh.set(lineKey(line), { line });
    for (const line of without(base.part ?? [], lines)) {
      const n = swaps.get(lineKey(line)) ?? 0;
      if (n > 0) swaps.set(lineKey(line), n - 1);
      else gone.add(line);
    }
  }
  return fresh.size + gone.size > 0 ? { fresh, gone } : null;
}

/** What two looks agree on; null: nothing. */
export function agreed(a: PageDifference, b: PageDifference): PageDifference | null {
  if (a.word || b.word) return a.word === b.word ? b : null;
  const fresh = new Map([...b.fresh].filter(([id]) => a.fresh.has(id)));
  const gone = new Set([...b.gone].filter((l) => a.gone.has(l)));
  return fresh.size + gone.size > 0 ? { fresh, gone } : null;
}

/** What is remembered after a look. `left`: a difference only it found, which
 *  the next look is to find again. */
export function remembered(rule: PageRule, had: PageBase | undefined, all: readonly string[], at: number, left?: PageDifference): PageBase {
  if (rule.word !== undefined) return { word: hasWord(rule, all) };
  const unsure = new Set([...(left?.fresh.values() ?? [])].flatMap((f) => (f.swap ? [] : [f.line])));
  const lines = all.filter((l) => !unsure.has(l));
  if (rule.part !== undefined) return { part: [...lines, ...(left?.gone ?? [])] };
  const day = dayOf(at);
  const known = new Map(had?.known);
  for (const line of lines) {
    const hash = hashOf(lineKey(line));
    // Last seen last, so the oldest go first.
    known.delete(hash);
    known.set(hash, day);
  }
  for (const [hash, seen] of known) if (day - seen > PAGE_WATCH.KNOWN_DAYS || known.size > PAGE_WATCH.KNOWN) known.delete(hash);
  return { known };
}

// ── The state of one routine ───────────────────────────────────────────────

/** A change on its way to the bot. `dueAt` is its wake's (0: none yet);
 *  `given`: its turn has the words. */
export interface PageChange { dueAt: number; fresh: string[]; more?: number; before?: string[]; now?: string[]; given?: true; tries?: number }

interface PageState {
  rule: PageRule;
  base?: PageBase;
  /** Lines the last look found. */
  count?: number;
  lookedAt?: number;
  next: number;
  cut?: true;
  failed?: { why: PageTrouble; since: number; times: number; told?: true };
  change?: PageChange;
  /** Looks in a row that found something new, and that found nothing. */
  streak: number;
  quiet: number;
  busy?: true;
  busyTold?: true;
  wokeAt?: number;
  /** The first of two looks found this. In memory: after a quit both come again. */
  doubt?: PageDifference;
}

const sameRule = (a: PageRule, b: PageRule): boolean => a.url === b.url && a.part === b.part && a.word === b.word && a.gone === b.gone;

const VERSION = 1;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const int = (v: unknown): v is number => Number.isSafeInteger(v);

function stored(s: PageState): unknown {
  const { base, doubt: _doubt, ...rest } = s;
  return { version: VERSION, ...rest, ...(base ? { base: { ...base, ...(base.known ? { known: [...base.known] } : {}) } } : {}) };
}

function parseState(raw: unknown): PageState | null {
  const r = raw as (Omit<PageState, 'base'> & { version?: unknown; base?: { known?: unknown; part?: unknown; word?: unknown } }) | null;
  if (!r || r.version !== VERSION || typeof r.rule?.url !== 'string' || !int(r.rule.everyMs) || !int(r.next)) return null;
  const { base } = r;
  const known = Array.isArray(base?.known) ? base.known.filter((k): k is [string, number] => Array.isArray(k) && typeof k[0] === 'string' && int(k[1])) : undefined;
  const c = r.change;
  const change = c && int(c.dueAt) && strings(c.fresh) ? { dueAt: c.dueAt, fresh: c.fresh, ...(int(c.more) ? { more: c.more } : {}), ...(strings(c.before) ? { before: c.before } : {}), ...(strings(c.now) ? { now: c.now } : {}), ...(c.given === true ? { given: true as const } : {}), ...(int(c.tries) ? { tries: c.tries } : {}) } : undefined;
  const f = r.failed;
  return {
    rule: { url: r.rule.url, everyMs: r.rule.everyMs, ...(typeof r.rule.part === 'string' ? { part: r.rule.part } : {}), ...(typeof r.rule.word === 'string' ? { word: r.rule.word } : {}), ...(r.rule.gone === true ? { gone: true as const } : {}) },
    ...(known ? { base: { known: new Map(known) } } : strings(base?.part) ? { base: { part: base.part } } : typeof base?.word === 'boolean' ? { base: { word: base.word } } : {}),
    ...(int(r.count) ? { count: r.count } : {}),
    ...(int(r.lookedAt) ? { lookedAt: r.lookedAt } : {}),
    next: r.next,
    ...(r.cut === true ? { cut: true as const } : {}),
    ...(f && typeof f.why === 'string' && int(f.since) && int(f.times) ? { failed: { why: f.why, since: f.since, times: f.times, ...(f.told === true ? { told: true as const } : {}) } } : {}),
    ...(change ? { change } : {}),
    streak: int(r.streak) ? r.streak : 0,
    quiet: int(r.quiet) ? r.quiet : 0,
    ...(r.busy === true ? { busy: true as const } : {}),
    ...(r.busyTold === true ? { busyTold: true as const } : {}),
    ...(int(r.wokeAt) ? { wokeAt: r.wokeAt } : {}),
  };
}

// ── At work ────────────────────────────────────────────────────────────────

/** A routine that a page starts, as the watch needs it. */
export interface WatchedPage { id: string; botId: string; rule: PageRule; quietHours?: RoutineQuietHours; active: boolean }

/** What a wake of such a routine tells the bot. Not ok: no turn. */
export type PageForWake = { ok: true; url: string; word?: string; gone?: true } & Pick<PageChange, 'fresh' | 'more' | 'before' | 'now'> | { ok: false };

/** How a watch stands, for the owner. */
export interface PageView {
  lookedAt?: number;
  next: number;
  /** Lines remembered of the whole page, the lines of the part, or whether the
   *  word is there. Absent: nothing is remembered yet. */
  lines?: number;
  part?: string[];
  word?: boolean;
  /** Only the first part of the page is read. */
  cut?: true;
  trouble?: PageTrouble;
  busy?: true;
  /** A change waits for the bot. */
  waiting?: true;
}

export interface PageWatchDeps {
  /** `<wmuxDir>/factory/page-watch`. */
  dir: string;
  routines: () => readonly WatchedPage[];
  /** Whether the bot may use the web; null: not known yet. */
  allowed: (botId: string) => boolean | null;
  /** The bot's web use is switched off: the routine rests until the owner acts. */
  pause: (routineId: string) => void;
  /** Queue its wake `dueAt`. False: not queued. */
  fire: (routineId: string, dueAt: number) => boolean;
  /** Without `list` nothing is known of a wake, so none is made. */
  wakes: () => (WakeSinkApi & Partial<Pick<WakeQueue, 'list'>>) | null;
  /** To the owner, once: it cannot be read, or changes all the time. */
  tell: (routineId: string, what: { kind: 'unreadable'; why: PageTrouble } | { kind: 'busy' }) => void;
  /** Whether an address holds a stored secret. */
  secret: (url: string) => boolean;
  /** What `view` says of a routine of this bot changed. */
  counted?: (botId: string) => void;
  fetch?: typeof fetchWebPage;
  now?: () => number;
}

const bare = (url: string): string => new URL(url).hostname.replace(/^www\./, '');
/** The same site: the same name, or one below the other. */
function sameSite(a: string, b: string): boolean {
  const [x, y] = [bare(a), bare(b)];
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
}
const SIGN_IN = /(?:^|[/_.-])(?:log[-_]?in|sign[-_]?in|logon|sso|auth)(?:[-_]?(?:form|page))?(?:[/_.-]|$)/i;
const signsIn = (url: string): boolean => SIGN_IN.test(new URL(url).pathname);

export class PageWatch {
  private readonly states = new Map<string, PageState>();
  /** What is kept cannot be read now, or is a newer wmux's: left alone, and read
   *  again at each round. */
  private readonly shut = new Map<string, 'kept' | 'newer'>();
  private readonly unsaved = new Set<string>();
  private readonly againAt = new Map<string, number>();
  private readonly told = new Map<string, string>();
  /** By site: when it was asked. */
  private readonly asked = new Map<string, number[]>();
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
    else if (this.states.size > 0 || this.deps.routines().length > 0) void this.look();
  }

  /** Look at this page at the next chance, whatever its time. False: it is not
   *  watched, or a change of it is on its way already. */
  lookNow(routineId: string): boolean {
    const s = this.states.get(routineId);
    if (!s || s.change || !this.find(routineId)?.active) return false;
    s.next = Math.min(s.next, this.now());
    this.unsaved.add(routineId);
    this.changed();
    return true;
  }

  view(routineId: string): PageView | undefined {
    const s = this.states.get(routineId);
    if (!s) {
      const why = this.shut.get(routineId);
      return why && { next: 0, trouble: why };
    }
    return {
      next: s.next,
      ...(s.lookedAt !== undefined ? { lookedAt: s.lookedAt } : {}),
      ...(s.base?.known ? { lines: s.count ?? 0 } : s.base?.part ? { part: fitting(s.base.part) } : s.base?.word !== undefined ? { word: s.base.word } : {}),
      ...(s.cut ? { cut: true as const } : {}),
      ...(s.failed ? { trouble: s.failed.why } : {}),
      ...(s.busy ? { busy: true as const } : {}),
      ...(s.change ? { waiting: true as const } : {}),
    };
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
    if (!s.change.given) {
      s.change.given = true;
      this.unsaved.add(routineId);
      // On disk soon, so that a wmux closed right after the turn repeats none.
      this.changed();
    }
    const { fresh, more, before, now } = s.change;
    return { ok: true, url: s.rule.url, fresh: [...fresh], ...(more ? { more } : {}), ...(before ? { before: [...before] } : {}), ...(now ? { now: [...now] } : {}), ...(s.rule.word !== undefined ? { word: s.rule.word } : {}), ...(s.rule.gone ? { gone: true as const } : {}) };
  }

  /** The owner cut the turn of the wake `dueAt`: they know of the change. */
  cut(routineId: string, dueAt: number): void {
    const s = this.states.get(routineId);
    if (s?.change?.dueAt !== dueAt) return;
    delete s.change;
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
      } else if (this.deps.routines().length > 0) {
        this.timer = setTimeout(() => { void this.look(); }, PAGE_WATCH.TICK_MS);
        this.timer.unref?.();
      }
      this.tellReaders();
    });
    return this.working;
  }

  private async round(): Promise<void> {
    const all = this.deps.routines();
    await this.forget(new Set(all.map((r) => r.id)));
    // Read before anything else: a wake that waits needs its words.
    for (const r of all) await this.alone(r.id, () => this.stateOf(r));
    // Who waits longest goes first: a site answers only so many an hour.
    const inTurn = all.map((r) => r.id).sort((a, b) => (this.states.get(a)?.next ?? 0) - (this.states.get(b)?.next ?? 0));
    for (const id of inTurn) {
      await this.alone(id, () => this.turnOf(id));
      await this.save(id);
    }
  }

  /** What goes wrong with one routine is not in the way of the others. */
  private async alone(id: string, work: () => Promise<void>): Promise<void> {
    if (this.over) return;
    try {
      await work();
    } catch (err) {
      console.warn(`[factory] the watched page of ${id}: ${String(err)}`);
    }
  }

  private async turnOf(id: string): Promise<void> {
    const s = this.states.get(id);
    const r = this.find(id);
    if (s && r) this.settle(r, s);
    if (!s || !r?.active) return;
    const allowed = this.deps.allowed(r.botId);
    if (allowed === false) this.deps.pause(id);
    else if (allowed && !(r.quietHours && inQuietHours(r.quietHours, this.now()))) {
      if (!s.change && this.due(s)) await this.lookAt(id, s);
      await this.hand(id, s);
    }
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

  /** Whether this site may be asked now; if so, it counts as asked. */
  private take(site: string): boolean {
    const now = this.now();
    const times = (this.asked.get(site) ?? []).filter((t) => t > now - 3_600_000 && t <= now);
    this.asked.set(site, times);
    if (times.length >= PAGE_WATCH.HOST_PER_HOUR || times.some((t) => now - t < PAGE_WATCH.HOST_GAP_MS)) return false;
    times.push(now);
    return true;
  }

  private async lookAt(id: string, s: PageState): Promise<void> {
    const url = webAddress(s.rule.url);
    let why: PageTrouble | null = !url || this.deps.secret(url) ? 'address' : null;
    if (url && !why) {
      if (!this.take(bare(url))) return;
      const got = await (this.deps.fetch ?? fetchWebPage)(url, { text: PAGE_WATCH.TEXT, mayFollow: (next) => sameSite(url, next) && !this.deps.secret(next) });
      // Changed, paused or deleted while the site answered.
      if (!this.current(id, s)) return;
      if (!got.ok) why = got.code;
      else if (signsIn(got.page.url) && !signsIn(url)) why = 'sign_in';
      else if (got.page.scripted) why = 'scripts';
      else {
        const before = s.failed;
        try {
          const seen = linesOf(s.rule, got.page.text, got.page.cut);
          if (!seen) why = 'no_part';
          // An empty answer is no page whose words all went.
          else if (seen.lines.length === 0) why = 'scripts';
          else this.read(id, s, seen.lines, seen.cut);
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

  private failed(id: string, s: PageState, why: PageTrouble): void {
    const now = this.now();
    const f = { why, since: Math.min(s.failed?.since ?? now, now), times: (s.failed?.times ?? 0) + 1, ...(s.failed?.told ? { told: true as const } : {}) };
    s.failed = f;
    delete s.doubt;
    s.next = now + Math.min(DAY_MS, PAGE_WATCH.RETRY_MS * 2 ** Math.min(f.times - 1, 10));
    // At the very first look the owner is still there to mend the address.
    if (f.told || (s.base && (f.times < PAGE_WATCH.TELL_AFTER || now - f.since < DAY_MS))) return;
    s.failed = { ...f, told: true };
    this.deps.tell(id, { kind: 'unreadable', why });
  }

  private read(id: string, s: PageState, lines: string[], cut: boolean): void {
    const now = this.now();
    delete s.failed;
    s.lookedAt = now;
    s.count = lines.length;
    if (cut) s.cut = true;
    else delete s.cut;
    s.next = now + s.rule.everyMs;
    if (!s.base) {
      s.base = remembered(s.rule, undefined, lines, now);
      return;
    }
    const found = difference(s.rule, s.base, lines, cut);
    const doubt = s.doubt;
    delete s.doubt;
    if (found) s.quiet = 0;
    else {
      s.quiet += 1;
      if (!s.busy || s.quiet >= PAGE_WATCH.QUIET_LOOKS) {
        s.streak = 0;
        delete s.busy;
      }
      // A word that is not there may be past the cut.
      if (s.rule.word === undefined) s.base = remembered(s.rule, s.base, lines, now);
      return;
    }
    // It changes all the time: what is new is kept for the one wake of a day.
    if (s.busy && s.wokeAt !== undefined && now >= s.wokeAt && now - s.wokeAt < DAY_MS) return;
    if (!doubt) {
      s.doubt = found;
      s.next = now + Math.min(PAGE_WATCH.CONFIRM_MS, s.rule.everyMs);
      return;
    }
    const sure = agreed(doubt, found);
    if (!sure) {
      // What came and went is known from now on, as the next advertisement is.
      // What only the second look found may be news: the next look says.
      if (s.base.known) s.base = remembered(s.rule, s.base, [...doubt.fresh.values()].map((f) => f.line), now);
      return;
    }
    if (sure.word !== 'back') s.change = this.changeOf(s, sure, lines);
    const left: PageDifference = { fresh: new Map([...found.fresh].filter(([key]) => !sure.fresh.has(key))), gone: new Set([...found.gone].filter((l) => !sure.gone.has(l))) };
    s.base = remembered(s.rule, s.base, lines, now, left);
    if (!s.change) return;
    s.streak += 1;
    if (s.streak >= PAGE_WATCH.BUSY_LOOKS && s.rule.everyMs < PAGE_WATCH.BUSY_EVERY_MS) {
      s.busy = true;
      if (!s.busyTold) {
        s.busyTold = true;
        this.deps.tell(id, { kind: 'busy' });
      }
    }
  }

  private changeOf(s: PageState, sure: PageDifference, lines: readonly string[]): PageChange {
    if (sure.word) {
      const word = folded(s.rule.word ?? '');
      return { dueAt: 0, fresh: s.rule.gone ? [] : fitting(lines.filter((l) => says(folded(l), word)).slice(0, 3), word) };
    }
    const all = [...sure.fresh.values()].map((f) => f.line);
    const fresh = fitting(all);
    return { dueAt: 0, fresh, ...(all.length > fresh.length ? { more: all.length - fresh.length } : {}), ...(s.rule.part !== undefined ? { before: fitting(s.base?.part ?? []), now: fitting(lines) } : {}) };
  }

  private wakeOf(r: WatchedPage, dueAt: number): WakeItem | undefined {
    return this.deps.wakes()?.list?.({ botId: r.botId }).filter((w) => w.reason.kind === 'routine' && w.reason.routineId === r.id && w.reason.dueAt === dueAt).pop();
  }

  /** A change whose turn is through goes, also while the routine is paused or it
   *  is quiet: the queue forgets a wake after a while. */
  private settle(r: WatchedPage, s: PageState): void {
    if (!s.change?.given || !this.deps.wakes()?.list) return;
    const wake = this.wakeOf(r, s.change.dueAt);
    if (wake && wake.state !== 'done') return;
    delete s.change;
    this.againAt.delete(r.id);
    this.unsaved.add(r.id);
  }

  /** Hand the change over, unless it is on its way. */
  private async hand(id: string, s: PageState): Promise<void> {
    const r = this.current(id, s);
    if (!s.change || !r || !this.deps.wakes()?.list) return;
    const wake = s.change.dueAt > 0 ? this.wakeOf(r, s.change.dueAt) : undefined;
    if (wake && (wake.state === 'queued' || wake.state === 'running' || wake.state === 'parked')) return;
    const again = this.againAt.get(id);
    if (again !== undefined && again > this.now() && again <= this.now() + DAY_MS) return;
    // No two of its wakes have one time, also when the clock was set back.
    const dueAt = this.now() + (s.change.dueAt === this.now() ? 1 : 0);
    const { given: _given, tries = 0, ...change } = s.change;
    s.change = { ...change, dueAt, tries: tries + 1 };
    this.againAt.set(id, this.now() + Math.min(DAY_MS, PAGE_WATCH.AGAIN_MS * 2 ** Math.min(tries, 10)));
    this.unsaved.add(id);
    // On disk first. Nothing waits between the last check and the wake.
    if (!await this.save(id) || !this.current(id, s) || this.deps.allowed(r.botId) !== true || !this.deps.fire(id, dueAt)) return;
    s.wokeAt = dueAt;
    this.unsaved.add(id);
  }

  // ── The routines' files ──

  private file(id: string): string {
    return path.join(this.deps.dir, `${id}.json`);
  }

  /** Read it once; begun anew when what is watched is another thing now. */
  private async stateOf(r: WatchedPage): Promise<void> {
    let s = this.states.get(r.id) ?? null;
    if (!s) {
      let refused = false;
      const raw = await atomicReadJSON<{ version?: unknown }>(this.file(r.id), { onUnreadable: () => { refused = true; } });
      const why = typeof raw?.version === 'number' && raw.version > VERSION ? 'newer' : !raw && refused ? 'kept' : null;
      if (why) {
        this.shut.set(r.id, why);
        return;
      }
      this.shut.delete(r.id);
      s = parseState(raw);
    }
    if (!s || !sameRule(s.rule, r.rule)) {
      s = { rule: { ...r.rule }, next: this.now(), streak: 0, quiet: 0 };
      this.unsaved.add(r.id);
    } else if (s.rule.everyMs !== r.rule.everyMs) {
      s.next = Math.min(s.next, (s.lookedAt ?? this.now()) + r.rule.everyMs);
      s.rule = { ...r.rule };
      this.unsaved.add(r.id);
    }
    this.states.set(r.id, s);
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

  /** Routines that are gone take what is kept of their page with them. */
  private async forget(ids: ReadonlySet<string>): Promise<void> {
    for (const id of [...this.states.keys(), ...this.shut.keys()]) {
      if (ids.has(id)) continue;
      for (const m of [this.states, this.shut, this.unsaved, this.againAt, this.told]) m.delete(id);
    }
    const names = await fs.promises.readdir(this.deps.dir).catch(() => [] as string[]);
    for (const name of names) {
      const id = name.split('.')[0];
      if (ROUTINE_ID_RE.test(id) && !ids.has(id)) await fs.promises.rm(path.join(this.deps.dir, name), { force: true }).catch(() => undefined);
    }
  }
}
