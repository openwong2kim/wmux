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
//     word that comes, or goes;
//   - the first look only remembers. A difference counts once a second look
//     CONFIRM_MS later finds it too: an advertisement or a counter is another
//     one by then;
//   - a page that is new look after look wakes the bot once a day, and the
//     owner is told once;
//   - a page that cannot be read is tried less and less often, and said once.
//     One that only says something with scripts counts as such, else it would
//     stay silent for ever;
//   - a change is on disk before its wake is queued and goes when that wake's
//     turn is done, so a crash repeats one and never loses one. Until then the
//     page is not looked at;
//   - what the page says is somebody else's words: they stand in the wake's
//     prompt, fenced, and in the routine's file here.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJSON } from '../../daemon/util/atomicWrite';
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
  /** Lines of a part, and the most of a page that are looked at. */
  PART_LINES: 30,
  LINES: 3_000,
  /** Lines remembered, and how long one that is gone is. */
  KNOWN: 5_000,
  KNOWN_DAYS: 30,
  /** Of a page's words: kept of a part, and told to the bot. */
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
  /** A wake that could not be queued is tried again after this. */
  AGAIN_MS: 5 * 60_000,
});

/** What the owner has watched. `part`: a phrase on the page. `word`: it comes,
 *  or with `gone` it goes. */
export interface PageRule { url: string; everyMs: number; part?: string; word?: string; gone?: true }

/** Why a page cannot be read: as webPage.ts says, or: it says nothing without
 *  scripts, the part is not on it, or its address holds a stored secret. */
export type PageTrouble = WebPageCode | 'scripts' | 'no_part' | 'address' | 'newer';

// ── What counts as changed (pure) ──────────────────────────────────────────

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const DATES_AND_TIMES: readonly RegExp[] = [
  /(?:19|20)\d\d\s?[-./]\s?\d{1,2}\s?[-./]\s?\d{1,2}(?:T(?=\d))?/g,
  /(?:19|20)\d\d\s?[년年]\s?(?:\d{1,2}\s?[월月]\s?(?:\d{1,2}\s?[일日])?)?/g,
  /\b\d{1,2}[-./]\d{1,2}[-./](?:19|20)?\d\d\b/g,
  /\d{1,2}\s?[월月]\s?\d{1,2}\s?[일日]/g,
  new RegExp(`\\b(?:${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH})(?:,?\\s+(?:19|20)\\d\\d)?\\b`, 'gi'),
  /(?:오전|오후|上午|下午)?\s?\d{1,2}:\d\d(?::\d\d)?(?:\s?[ap]\.?m\b\.?)?/gi,
  /(?:오전|오후)?\s?\d{1,2}시(?:\s?\d{1,2}분)?(?!간)/g,
  /\d+\s?(?:초|분|시간|일|주|개월|달|년)\s?전|방금(?:\s?전)?/g,
  /\b(?:\d+|an?)\s+(?:second|minute|min|hour|day|week|month|year)s?\s+ago\b|\bjust now\b/gi,
];
const PRICE = /[\p{Sc}%‰]|\d\s?(?:원|円|元|zł|won\b|usd\b|eur\b|krw\b|pln\b|jpy\b|cny\b|gbp\b|percent\b|퍼센트)|\b(?:usd|eur|krw|pln|jpy|cny|gbp)\s?\d/iu;

/** A line as it is compared: its dates and times, and its numbers when it
 *  names no price or percentage, are all the same. */
export function lineKey(line: string): string {
  const plain = DATES_AND_TIMES.reduce((t, re) => t.replace(re, ' ~ '), line);
  return (PRICE.test(plain) ? plain : plain.replace(/\d(?:[\d.,]*\d)?/g, '#')).replace(/\s+/g, ' ').trim();
}

const tidy = (s: string): string => withoutHiddenText(s).normalize('NFC').replace(/\s+/g, ' ').trim();
const folded = (s: string): string => tidy(s).toLowerCase();

/** The lines of a page a rule looks at; null: the part is not there. */
export function linesOf(rule: PageRule, text: string): string[] | null {
  const all = text.split('\n').map((l) => tidy(l.replace(/^- /, ''))).filter((l) => l !== '' && l !== '-');
  if (rule.part === undefined) return [...new Set(all)].slice(0, PAGE_WATCH.LINES);
  const phrase = folded(rule.part);
  const from = all.findIndex((l) => folded(l).includes(phrase));
  return from < 0 ? null : fitting(all.slice(from, from + PAGE_WATCH.PART_LINES));
}

/** The first lines that fit PAGE_WATCH.CHARS, each cut to LINE_CHARS. */
function fitting(lines: readonly string[]): string[] {
  let left = PAGE_WATCH.CHARS;
  const out: string[] = [];
  for (const line of lines) {
    const shown = line.length > PAGE_WATCH.LINE_CHARS ? `${line.slice(0, PAGE_WATCH.LINE_CHARS - 1)}\u2026` : line;
    if ((left -= shown.length + 1) < 0) break;
    out.push(shown);
  }
  return out;
}

/** What is remembered of a page: the hashes of its lines with the day each was
 *  last there, a part's own lines, or whether the word is there. */
export interface PageBase { known?: Map<string, number>; part?: string[]; word?: boolean }

const hashOf = (key: string): string => createHash('sha256').update(key).digest('base64url').slice(0, 16);
const hasWord = (rule: PageRule, lines: readonly string[]): boolean => folded(lines.join(' ')).includes(folded(rule.word ?? ''));
const dayOf = (at: number): number => Math.floor(at / DAY_MS);

/** New lines by what makes them the same at two looks, and lines that went. */
export interface PageDifference { fresh: Map<string, string>; gone: Set<string>; word?: true }

/** What is new of `lines` against what is remembered; null: nothing. */
export function difference(rule: PageRule, base: PageBase, lines: readonly string[]): PageDifference | null {
  if (rule.word !== undefined) {
    const is = hasWord(rule, lines);
    return is !== base.word && is === (rule.gone !== true) ? { fresh: new Map(), gone: new Set(), word: true } : null;
  }
  const fresh = new Map<string, string>();
  const gone = new Set<string>();
  if (rule.part === undefined) {
    for (const line of lines) {
      const key = lineKey(line);
      if (!base.known?.has(hashOf(key))) fresh.set(key, line);
    }
  } else {
    const had = new Set(base.part);
    const hadKeys = new Set((base.part ?? []).map(lineKey));
    const now = new Set(lines);
    const nowKeys = new Set(lines.map(lineKey));
    // Of a line whose numbers changed, they must be the same at both looks.
    for (const line of lines) if (!had.has(line)) fresh.set(hadKeys.has(lineKey(line)) ? line : lineKey(line), line);
    for (const line of had) if (!now.has(line) && !nowKeys.has(lineKey(line))) gone.add(line);
  }
  return fresh.size + gone.size > 0 ? { fresh, gone } : null;
}

/** What two looks agree on; null: nothing. */
export function agreed(a: PageDifference, b: PageDifference): PageDifference | null {
  if (a.word || b.word) return a.word && b.word ? b : null;
  const fresh = new Map([...b.fresh].filter(([id]) => a.fresh.has(id)));
  const gone = new Set([...b.gone].filter((l) => a.gone.has(l)));
  return fresh.size + gone.size > 0 ? { fresh, gone } : null;
}

/** What is remembered after a look. */
export function remembered(rule: PageRule, had: PageBase | undefined, lines: readonly string[], at: number): PageBase {
  if (rule.word !== undefined) return { word: hasWord(rule, lines) };
  if (rule.part !== undefined) return { part: [...lines] };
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
export interface PageChange { dueAt: number; fresh: string[]; more?: number; before?: string[]; now?: string[]; given?: true }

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
  const change = c && int(c.dueAt) && strings(c.fresh) ? { dueAt: c.dueAt, fresh: c.fresh, ...(int(c.more) ? { more: c.more } : {}), ...(strings(c.before) ? { before: c.before } : {}), ...(strings(c.now) ? { now: c.now } : {}), ...(c.given === true ? { given: true as const } : {}) } : undefined;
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
const SIGN_IN = /(?:^|\/)(?:log-?in|sign-?in|sso|auth)(?:[/.]|$)/i;
const signsIn = (url: string): boolean => SIGN_IN.test(new URL(url).pathname);

export class PageWatch {
  private readonly states = new Map<string, PageState>();
  /** A newer wmux's file: left alone. */
  private readonly newer = new Set<string>();
  private readonly unsaved = new Set<string>();
  /** Loaded in this run, and its change not judged yet. */
  private readonly restarted = new Set<string>();
  private readonly againAt = new Map<string, number>();
  private readonly told = new Map<string, string>();
  /** By site: when it was asked. */
  private readonly asked = new Map<string, number[]>();
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private working: Promise<void> | null = null;
  private more = false;

  constructor(private readonly deps: PageWatchDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    this.running = true;
    this.changed();
  }

  dispose(): void {
    this.running = false;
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
    if (!s) return this.newer.has(routineId) ? { next: 0, trouble: 'newer' } : undefined;
    return {
      next: s.next,
      ...(s.lookedAt !== undefined ? { lookedAt: s.lookedAt } : {}),
      ...(s.base?.known ? { lines: s.count ?? 0 } : s.base?.part ? { part: [...s.base.part] } : s.base?.word !== undefined ? { word: s.base.word } : {}),
      ...(s.cut ? { cut: true as const } : {}),
      ...(s.failed ? { trouble: s.failed.why } : {}),
      ...(s.busy ? { busy: true as const } : {}),
      ...(s.change ? { waiting: true as const } : {}),
    };
  }

  /** What is kept of every such routine is read. */
  ready(): boolean {
    return !this.running || this.deps.routines().every((r) => this.states.has(r.id) || this.newer.has(r.id));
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
      this.deps.counted?.(r.botId);
    }
  }

  /** One round over every routine; resolves when it is done. */
  look(): Promise<void> {
    this.working ??= this.round().catch((err) => console.warn(`[factory] watched pages: ${String(err)}`)).finally(() => {
      this.working = null;
      if (!this.running) return;
      this.tellReaders();
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      if (this.more) {
        this.more = false;
        void this.look();
      } else if (this.deps.routines().length > 0) {
        this.timer = setTimeout(() => { void this.look(); }, PAGE_WATCH.TICK_MS);
        this.timer.unref?.();
      }
    });
    return this.working;
  }

  private async round(): Promise<void> {
    const all = this.deps.routines();
    await this.forget(new Set(all.map((r) => r.id)));
    // Read before anything else: a wake that waits needs its words.
    for (const r of all) await this.stateOf(r);
    for (const { id } of all) {
      const s = this.states.get(id);
      const r = this.find(id);
      if (s && r?.active) {
        const allowed = this.deps.allowed(r.botId);
        if (allowed === false) this.deps.pause(id);
        else if (allowed && !(r.quietHours && inQuietHours(r.quietHours, this.now()))) {
          if (!s.change && this.due(s.next)) await this.lookAt(id, s);
          await this.hand(id, s);
        }
      }
      await this.save(id);
    }
  }

  /** Whether the time `t` has come; further off than it was ever set, the
   *  clock was set back since. */
  private due(t: number): boolean {
    return t <= this.now() || t > this.now() + 31 * DAY_MS;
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
    let lines: string[] | null = null;
    let cut = false;
    if (url && !why) {
      if (!this.take(bare(url))) return;
      const got = await (this.deps.fetch ?? fetchWebPage)(url, { mayFollow: (next) => sameSite(url, next) && !this.deps.secret(next) });
      // Changed, paused or deleted while the site answered.
      if (this.states.get(id) !== s || !this.find(id)?.active) return;
      if (!got.ok) why = got.code;
      else if (signsIn(got.page.url) && !signsIn(url)) why = 'sign_in';
      else if (got.page.scripted) why = 'scripts';
      else {
        cut = got.page.cut;
        lines = linesOf(s.rule, got.page.text);
        if (!lines) why = 'no_part';
      }
    }
    this.unsaved.add(id);
    if (why || !lines) this.failed(id, s, why ?? 'no_part');
    else this.read(id, s, lines, cut);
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
    const found = difference(s.rule, s.base, lines);
    const doubt = s.doubt;
    delete s.doubt;
    if (!found) {
      s.quiet += 1;
      if (!s.busy || s.quiet >= PAGE_WATCH.QUIET_LOOKS) {
        s.streak = 0;
        delete s.busy;
      }
      s.base = remembered(s.rule, s.base, lines, now);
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
      if (s.base.known) s.base = remembered(s.rule, s.base, [...doubt.fresh.values()], now);
      return;
    }
    s.change = this.changeOf(s, sure, lines);
    s.base = remembered(s.rule, s.base, lines, now);
    s.quiet = 0;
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
      return { dueAt: 0, fresh: s.rule.gone ? [] : fitting(lines.filter((l) => folded(l).includes(word)).slice(0, 3)) };
    }
    const all = [...sure.fresh.values()];
    const fresh = fitting(all);
    return { dueAt: 0, fresh, ...(all.length > fresh.length ? { more: all.length - fresh.length } : {}), ...(s.rule.part !== undefined ? { before: [...(s.base?.part ?? [])], now: [...lines] } : {}) };
  }

  private wakeOf(r: WatchedPage, dueAt: number): WakeItem | undefined {
    return this.deps.wakes()?.list?.({ botId: r.botId }).filter((w) => w.reason.kind === 'routine' && w.reason.routineId === r.id && w.reason.dueAt === dueAt).pop();
  }

  /** Settle the change on its way, or hand it over. */
  private async hand(id: string, s: PageState): Promise<void> {
    const get = (): WatchedPage | undefined => { const r = this.find(id); return r?.active ? r : undefined; };
    const r = get();
    if (!s.change || !r || !this.deps.wakes()?.list) return;
    const wake = s.change.dueAt > 0 ? this.wakeOf(r, s.change.dueAt) : undefined;
    const restarted = this.restarted.delete(id);
    if (wake && (wake.state === 'queued' || wake.state === 'running' || wake.state === 'parked')) return;
    if (wake?.state === 'done' && s.change.given || wake?.state === 'interrupted' && !restarted) {
      // Told, or cut by the owner. The next look is a whole interval on.
      delete s.change;
      this.unsaved.add(id);
      return;
    }
    const again = this.againAt.get(id);
    if (again !== undefined && again > this.now() && again <= this.now() + PAGE_WATCH.AGAIN_MS) return;
    // No two of its wakes have one time, also when the clock was set back.
    const dueAt = this.now() + (s.change.dueAt === this.now() ? 1 : 0);
    const { given: _given, ...change } = s.change;
    s.change = { ...change, dueAt };
    this.unsaved.add(id);
    // On disk first. Nothing waits between the last check and the wake.
    if (!await this.save(id) || this.states.get(id) !== s || !get() || this.deps.allowed(r.botId) !== true) return;
    if (!this.deps.fire(id, dueAt)) {
      this.againAt.set(id, this.now() + PAGE_WATCH.AGAIN_MS);
      return;
    }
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
      try {
        // Between two writes the last one is the backup (atomicWrite's rotation).
        const text = await fs.promises.readFile(this.file(r.id), 'utf8').catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
          return fs.promises.readFile(`${this.file(r.id)}.bak`, 'utf8');
        });
        const raw = JSON.parse(text) as { version?: unknown } | null;
        if (typeof raw?.version === 'number' && raw.version > VERSION) {
          this.newer.add(r.id);
          return;
        }
        s = parseState(raw);
        if (s) this.restarted.add(r.id);
      } catch {
        s = null;
      }
    }
    if (!s || !sameRule(s.rule, r.rule)) {
      s = { rule: { ...r.rule }, next: this.now(), streak: 0, quiet: 0 };
      this.restarted.delete(r.id);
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
    for (const id of [...this.states.keys(), ...this.newer]) {
      if (ids.has(id)) continue;
      for (const m of [this.states, this.newer, this.unsaved, this.restarted, this.againAt, this.told]) m.delete(id);
    }
    const names = await fs.promises.readdir(this.deps.dir).catch(() => [] as string[]);
    for (const name of names) {
      const id = name.split('.')[0];
      if (ROUTINE_ID_RE.test(id) && !ids.has(id)) await fs.promises.rm(path.join(this.deps.dir, name), { force: true }).catch(() => undefined);
    }
  }
}
