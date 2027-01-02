// A watched page: what counts as changed, when a look goes out, what is said of
// a page that cannot be read, and that a change is neither lost nor told twice.
import * as fs from 'node:fs';
import fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WakeItem, WakeState } from '../../../shared/wake';
import { PAGE_WATCH, PageWatch, agreed, applied, difference, lineKey, linesOf, remembered, type PageRule, type PageWatchDeps, type WatchedPage } from '../pageWatch';
import { WakeQueue, wakeQueuePath } from '../wakeQueue';
import type { fetchWebPage } from '../webPage';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const URL_ = 'https://example.com/notices';
const ID = 'r-page00001';
const BOT = 'bot-0000000a';
const whole: PageRule = { url: URL_, everyMs: HOUR };

describe('what counts as the same line', () => {
  it.each([
    ['Updated 2027-01-02 09:15', 'Updated 2026-12-31 18:02'],
    ['수정 2027. 1. 2. 오후 3:10', '수정 2026. 12. 31. 오전 9:05'],
    ['2027년 1월 2일 기준', '2027년 2월 11일 기준'],
    ['3분 전', '2시간 전'],
    ['Posted 5 minutes ago', 'Posted an hour ago'],
    ['January 2, 2027', 'Feb 11, 2027'],
    ['2 January 2027', '11 February 2027'],
    ['조회 1,234', '조회 1,240'],
    ['Seats left: 12', 'Seats left: 3'],
    ['1월 2일(금)', '1월 3일(토)'],
    ['Fri, Jan 2', 'Sat, Jan 3'],
    ['2027-01-02 Saturday', '2027-01-03 Sunday'],
    ['어제 올라옴', '오늘 올라옴'],
    ['Posted yesterday', 'Posted today'],
    ['Lamp ₩39,000 Jan 2, 2027', 'Lamp ₩39,000 Feb 11, 2027'],
    ['$39, updated 2 January', '$39, updated 11 February'],
    ['₩39,000 May 5', '₩39,000 May 19'],
    ['30% off until May 5, 2000 zł', '30% off until May 9, 2000 zł'],
  ])('%s = %s', (a, b) => { expect(lineKey(a)).toBe(lineKey(b)); });

  it.each([
    ['₩39,000', '₩35,000'], ['39,000원', '35,000원'], ['$1299.99', '$1199.99'], ['2099.99 USD', '1999.99 USD'], ['20% off', '30% off'], ['1 299,00 zł', '1 199,00 zł'],
    ['Sold out', 'In stock'], ['January sale', 'February sale'], ['May 2027 was good', 'Maybe 2027 was good'], ['Market 5 opens', 'Decks 5 opens'],
    ['램프 39만원', '램프 35만원'], ['3万円', '2万円'], ['CHF 39', 'CHF 35'], ['1 299 kr', '1 199 kr'], ['Price $15 may change', 'Price $20 may change'], ['May 10% off', 'May 20% off'], ['$12.99 may vary', '$12.49 may vary'],
    ['Sunday market', 'Monday market'],
    ['15.99-25.99 zł', '12.99-25.99 zł'], ['2000.50-3000.50 zł', '2010.50-3000.50 zł'], ['From May 10 zł', 'From May 20 zł'], ['USD 15 may change', 'USD 20 may change'], ['May 10,000원', 'May 20,000원'],
  ])('%s is not %s', (a, b) => { expect(lineKey(a)).not.toBe(lineKey(b)); });
});

describe('what is new on a page', () => {
  const see = (rule: PageRule, before: string, after: string, cut = false) => {
    const was = linesOf(rule, before, cut);
    const is = linesOf(rule, after, cut);
    if (!was || !is) throw new Error('no part');
    const d = difference(rule, remembered(rule, undefined, was.lines, 0), is.lines, is.cut);
    return d && { fresh: [...d.fresh.values()].map((f) => f.line), gone: [...d.gone.values()], ...(d.word ? { word: d.word } : {}) };
  };

  it('the whole page: a line that was not there; not one that only went, moved or counts on', () => {
    expect(see(whole, 'A\nB\nviews 10', 'B\nA\nviews 11')).toBeNull();
    expect(see(whole, 'A\nB', 'A')).toBeNull();
    expect(see(whole, '- A\n\nB', 'A\nC\nB')).toEqual({ fresh: ['C'], gone: [] });
    expect(see(whole, 'Lamp ₩39,000', 'Lamp ₩35,000')?.fresh).toEqual(['Lamp ₩35,000']);
  });

  it('a part: the lines from the phrase on, with numbers and with what went', () => {
    const rule: PageRule = { ...whole, part: 'deadline' };
    expect(see(rule, 'News\nDeadline\nJan 5\nRoom 2', 'Other news\nDeadline\nJan 9\nRoom 2')?.fresh).toEqual(['Jan 9']);
    expect(see(rule, 'News\nDeadline\nJan 5', 'Other news\nDeadline\nJan 5')).toBeNull();
    expect(see(rule, 'Deadline\nJan 5\nBring a pen', 'Deadline\nJan 5')).toEqual({ fresh: [], gone: ['Bring a pen'] });
    expect(linesOf(rule, 'News only')).toBeNull();
    expect(linesOf(rule, `Deadline\n${Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n')}`)?.lines).toHaveLength(PAGE_WATCH.PART_LINES);
    // One of two lines that differ in a number went, or one of two that are the same.
    expect(see(rule, 'Deadline\nJan 5\nJan 9', 'Deadline\nJan 5')).toEqual({ fresh: [], gone: ['Jan 9'] });
    expect(see(rule, 'Deadline\nSold out\nSold out', 'Deadline\nSold out')).toEqual({ fresh: [], gone: ['Sold out'] });
  });

  it('a long line is compared whole, and told by the sentence that changed', () => {
    const long = (day: string) => `Deadline ${'Some words that stay as they are. '.repeat(25)}It ends on Jan ${day}. ${'More of the same. '.repeat(10)}`;
    expect(see({ ...whole, part: 'deadline' }, long('5'), long('9'))?.fresh).toEqual(['It ends on Jan 9.']);
    const data = (price: number) => JSON.stringify({ items: Array.from({ length: 60 }, (_, i) => ({ name: `lamp ${'abcdefgh'[i % 8]}${i}`, price: i === 40 ? `$${price}` : '$5' })) });
    expect(see(whole, data(39), data(35))?.fresh).toEqual(['"price":"$35"}']);
  });

  it('a page made to be slow to compare is not', () => {
    const from = Date.now();
    for (const text of ['1'.repeat(200_000), '1만'.repeat(66_000), 'a '.repeat(100_000), 'jan '.repeat(50_000), '(~'.repeat(100_000), '2027-'.repeat(40_000)]) {
      see(whole, 'A', text);
      see({ ...whole, word: 'a' }, 'B', text);
    }
    expect(Date.now() - from).toBeLessThan(5_000);
  });

  it('of a page that is cut: neither its last line, nor what moved in from past the cut, nor a word that may be there', () => {
    const text = (from: number, extra = '') => `${extra}${Array.from({ length: 20 }, (_, i) => `Notice ${'abcdefghijklmnopqrstuvwxyz'[from + i]}`).join('\n')}\nhalf a li`;
    expect(see(whole, text(0), text(0).slice(0, -3), true)).toBeNull();
    // A line went above, so the page shows one more at its end.
    expect(see(whole, text(0), text(1), true)).toBeNull();
    expect(see(whole, text(0), text(0, 'Brand new\n'), true)?.fresh).toEqual(['Brand new']);
    expect(linesOf(whole, `${'One whole sentence of it. '.repeat(30)}and hal`, true)?.lines).toEqual(['One whole sentence of it.']);
    expect(see({ ...whole, word: 'Notice a', gone: true }, text(0), text(1), true)).toBeNull();
    expect(see({ ...whole, word: 'Notice a', gone: true }, text(0), text(1))).toMatchObject({ word: 'awaited' });
  });

  it('of a page that is cut: a list that is another one below the same menu is new', () => {
    const list = (name: string, age: (i: number) => string) => `${[...'abcdefghij'].map((c) => `Menu ${c}`).join('\n')}\n${[...'abcdefghijklmnopqrst'].map((c, i) => `${name} ${c}\n${age(i)}`).join('\n')}\nhalf a li`;
    const fresh = see(whole, list('Old', (i) => `${i + 1} days ago`), list('New', () => 'Today'), true)?.fresh;
    expect([fresh?.length, fresh?.[0], fresh?.at(-1)]).toEqual([20, 'New a', 'New t']);
  });

  it('a word: when it comes, or when it goes, never the other way', () => {
    const comes: PageRule = { ...whole, word: 'In  Stock' };
    const goes: PageRule = { ...comes, gone: true };
    expect(see(comes, 'Sold out', 'now in stock!')).toMatchObject({ word: 'awaited' });
    expect(see(comes, 'in stock', 'Sold out')).toMatchObject({ word: 'back' });
    expect(see(goes, 'in stock', 'Sold out')).toMatchObject({ word: 'awaited' });
    expect(see(goes, 'Sold out', 'in stock')).toMatchObject({ word: 'back' });
    expect(see(comes, 'Sold out', 'Sold out!')).toBeNull();
    // Not in the end of a longer word; what comes after it may be anything.
    const free: PageRule = { ...whole, word: 'available' };
    expect(see(free, 'Currently unavailable', 'Available now')).toMatchObject({ word: 'awaited' });
    expect(see({ ...whole, word: 'ticket' }, 'None', 'Tickets!')).toMatchObject({ word: 'awaited' });
    expect(see({ ...whole, word: '품절' }, '판매 중', '현재품절입니다')).toMatchObject({ word: 'awaited' });
  });

  it('two looks agree on what both found', () => {
    const d = (...lines: string[]) => difference(whole, { known: new Map() }, lines)!;
    expect([...agreed(d('Ad one', 'News'), d('Ad two', 'News'))!.fresh.keys()]).toEqual(['News']);
    expect(agreed(d('Ad one'), d('Ad two'))).toBeNull();
    // A counter in a part is another number at each look.
    const part: PageRule = { ...whole, part: 'Seats' };
    const base = { part: ['Seats', 'left: 12'] };
    expect(agreed(difference(part, base, ['Seats', 'left: 9'])!, difference(part, base, ['Seats', 'left: 8'])!)).toBeNull();
    expect(agreed(difference(part, base, ['Seats', 'left: 0'])!, difference(part, base, ['Seats', 'left: 0'])!)?.fresh.size).toBe(1);
  });

  it('of a part the order counts: two prices that change places are a change', () => {
    const rule: PageRule = { ...whole, part: 'Prices' };
    expect(see(rule, 'Prices\nLamp\n$39\nChair\n$59', 'Prices\nLamp\n$59\nChair\n$39')).toEqual({ fresh: ['$59', '$39'], gone: [] });
    expect(see(rule, 'Prices\nLamp\nChair', 'Prices\nChair\nLamp')).not.toBeNull();
  });

  it('of a part, what is remembered and every change found give what the page says now', () => {
    const rule: PageRule = { ...whole, part: 'P' };
    const words = ['P', 'a', 'b', 'left: 1', 'left: 2', 'left: 3', '$5', '$6', 'a'];
    let seed = 7;
    const some = () => ['P', ...Array.from({ length: 12 }, () => { seed = (seed * 48271) % 2147483647; return words[seed % words.length]; })].slice(0, 3 + (seed % 10));
    for (let i = 0; i < 2_000; i++) {
      const [was, is] = [some(), some()];
      const d = difference(rule, { part: was }, is);
      if (d) expect(applied(was, d)).toEqual(is);
      else expect(is).toEqual(was);
    }
    // Long ones, of other words and of other numbers only.
    const long = (w: string, n: number) => ['P', ...Array.from({ length: 9_000 }, (_, i) => `${w}${2 * i + n}`)];
    for (const [was, is] of [[long('a', 0), long('b', 0)], [long('', 0), long('', 1)], [[...long('', 0), ...long('a', 0)], long('', 1)]]) {
      const from = performance.now();
      expect(applied(was, difference(rule, { part: was }, is)!)).toEqual(is);
      expect(performance.now() - from).toBeLessThan(1_000);
    }
  });

  it('a new line of a part must say the same at both looks, its numbers too', () => {
    const rule: PageRule = { ...whole, part: 'Prices' };
    const look = (...lines: string[]) => difference(rule, { part: ['Prices'] }, ['Prices', ...lines])!;
    expect(agreed(look('Seats left: 9'), look('Seats left: 8'))).toBeNull();
    expect(agreed(look('Seats left: 8'), look('Seats left: 8'))?.fresh.size).toBe(1);
  });

  it('of a part two looks agree on a new line wherever it stood, and on a line that only moved when it moved to one place', () => {
    const rule: PageRule = { ...whole, part: 'P' };
    const both = (was: string[], a: string[], b: string[]) => {
      const sure = agreed(difference(rule, { part: was }, a)!, difference(rule, { part: was }, b)!);
      return sure && { fresh: [...sure.fresh.values()].map((f) => f.line), now: applied(was, sure) };
    };
    // Below an advertisement that comes and goes.
    expect(both(['P', 'ad one', 'X'], ['P', 'News', 'ad two', 'X'], ['P', 'News', 'ad one', 'X'])).toEqual({ fresh: ['News'], now: ['P', 'News', 'ad one', 'X'] });
    expect(both(['P', 'A', 'B', 'C', 'D'], ['P', 'B', 'C', 'D', 'A'], ['P', 'B', 'C', 'A', 'D'])).toBeNull();
    expect(both(['P', 'A', 'B', 'C', 'D'], ['P', 'B', 'C', 'D', 'A'], ['P', 'B', 'C', 'D', 'A'])).toEqual({ fresh: ['A'], now: ['P', 'B', 'C', 'D', 'A'] });
    // It took the place of a line that one look still found.
    expect(both(['P', 'left: 1'], ['P', 'left: 1', 'left: 2'], ['P', 'left: 2'])).toEqual({ fresh: ['left: 2'], now: ['P', 'left: 1', 'left: 2'] });
    const words = ['a', 'b', 'c', 'left: 1', 'left: 2', 'left: 3', '$5', '$6'];
    let seed = 11;
    const some = () => ['P', ...Array.from({ length: 9 }, () => { seed = (seed * 48271) % 2147483647; return words[seed % words.length]; })].slice(0, 3 + (seed % 8));
    for (let i = 0; i < 3_000; i++) {
      const [was, a, b] = [some(), some(), some()];
      const [da, db] = [difference(rule, { part: was }, a), difference(rule, { part: was }, b)];
      if (!da || !db) continue;
      const sure = agreed(da, db);
      const now = sure ? applied(was, sure) : was;
      for (const line of a) if (b.includes(line) && (was.includes(line) || sure)) expect(now, JSON.stringify([was, a, b])).toContain(line);
      for (const line of now) expect([...was, ...b]).toContain(line);
      const same = agreed(db, db);
      expect(applied(was, same!)).toEqual(b);
    }
  });

  it('of a long part, a line that did not change is not new', () => {
    const rule: PageRule = { ...whole, part: 'P' };
    const at = (n: number) => ['P', `first ${n}`, ...Array.from({ length: 3_000 }, (_, i) => `${i}`), `last ${n}`];
    const look = (n: number) => difference(rule, { part: at(1) }, at(n))!;
    expect([...look(2).fresh.values()].map((f) => f.line)).toEqual(['first 2', 'last 2']);
    expect(agreed(look(2), look(3))).toBeNull();
    expect(applied(at(1), look(2))).toEqual(at(2));
  });

  it('a line is forgotten 30 days after it was last there', () => {
    const one = remembered(whole, undefined, ['A', 'B'], 0);
    const month = remembered(whole, one, ['A'], 30 * DAY);
    expect(difference(whole, month, ['B'])).toBeNull();
    expect(difference(whole, remembered(whole, month, ['A'], 31 * DAY), ['B'])?.fresh.size).toBe(1);
    expect(JSON.stringify([...one.known!])).not.toMatch(/"A"|"B"/);
  });
});

describe('PageWatch', () => {
  let dir = '';
  let clock = 0;
  const all: PageWatch[] = [];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-page-watch-'));
    clock = new Date(2027, 0, 4, 12, 0).getTime();
  });
  afterEach(async () => {
    for (const w of all.splice(0)) {
      w.dispose();
      await w.look();
      w.dispose();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  type Page = Awaited<ReturnType<typeof fetchWebPage>>;
  const page = (text: string, over: Record<string, unknown> = {}): Page => ({ ok: true, page: { url: URL_, title: 'T', text, cut: false, links: [], ...over } });
  const down = (code = 'unreachable'): Page => ({ ok: false, reason: 'x', code } as Page);

  function rig(rule: PageRule = whole, over: Partial<PageWatchDeps> = {}) {
    const state = { page: page('A\nB'), allowed: true as boolean | null, fires: true };
    const rows: WatchedPage[] = [{ id: ID, botId: BOT, rule, active: true }];
    const wakes: WakeItem[] = [];
    const said: string[] = [];
    const paused: string[] = [];
    const asked: Array<{ url: string; at: number; mayFollow: (u: string) => boolean }> = [];
    const given = new Set<number>();
    const make = () => {
      const w = new PageWatch({
        dir, routines: () => rows, allowed: () => state.allowed, pause: (id) => { paused.push(id); rows[0].active = false; },
        fire: (routineId, dueAt) => {
          if (!state.fires) return false;
          wakes.push({ id: `w-${wakes.length}`, botId: BOT, state: 'queued', reason: { kind: 'routine', routineId, dueAt } } as WakeItem);
          return true;
        },
        wakes: () => ({ enqueue: () => null, list: () => wakes }) as never,
        unparsed: () => new Set(),
        // A turn that had the words and ended told its owner (pageRoutine.os.test.ts has the others).
        posted: (_id, dueAts) => wakes.some((x) => x.state === 'done' && given.has((x.reason as { dueAt: number }).dueAt) && dueAts.includes((x.reason as { dueAt: number }).dueAt)),
        // The first look has tests of its own (pageRoutine.os.test.ts).
        tell: (_id, what) => { if (what.kind !== 'first') said.push(what.kind === 'unreadable' ? what.why : what.kind); },
        secret: (url) => url.includes('hunter2'),
        fetch: (async (url: string, d: { mayFollow: (u: string) => boolean }) => { asked.push({ url, at: clock, mayFollow: d.mayFollow }); return state.page; }) as never,
        now: () => clock, ...over,
      });
      // Rounds are run by hand here, so its own timer never starts.
      all.push(w);
      const words = w.forWake.bind(w);
      w.forWake = (id, dueAt) => { const told = words(id, dueAt); if (told.ok) given.add(dueAt); return told; };
      return w;
    };
    const w = make();
    /** Time goes on by `ms`, and a round runs at its end. */
    const after = async (ms: number, watch = w) => { clock += ms; await watch.look(); };
    /** One whole look: the regular one, and the second when there is one. */
    const turn = async (text: string) => { state.page = page(text); await after(HOUR); await after(PAGE_WATCH.CONFIRM_MS); };
    const end = async (to: WakeState = 'done', cut = false) => {
      const wake = wakes.at(-1)!;
      const { dueAt } = wake.reason as { dueAt: number };
      const told = w.forWake(ID, dueAt);
      wake.state = to;
      if (cut) w.cut(ID, dueAt);
      await w.look();
      return told;
    };
    return { w, make, state, rows, wakes, said, paused, asked, after, turn, end };
  }
  const file = () => path.join(dir, `${ID}.json`);
  /** Nothing is kept: the next rig begins anew. */
  const another = () => { for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true }); };

  it('the first look only remembers and says what; nothing new wakes nobody and says nothing', async () => {
    const r = rig();
    await r.w.look();
    expect(r.w.view(ID)).toEqual({ lookedAt: clock, next: clock + HOUR, lines: 2 });
    await r.after(HOUR - MIN);
    expect(r.asked).toHaveLength(1);
    await r.after(MIN);
    await r.after(HOUR);
    expect([r.asked.length, r.wakes.length, r.said.length]).toEqual([3, 0, 0]);
  });

  it('a change both looks find wakes the bot once, with its words; then the page is as before', async () => {
    const r = rig();
    await r.w.look();
    r.state.page = page('A\nB\nNew notice');
    await r.after(HOUR);
    expect(r.wakes).toHaveLength(0);
    await r.after(PAGE_WATCH.CONFIRM_MS);
    expect(r.wakes).toHaveLength(1);
    // No look while it is on its way, and no second wake.
    await r.after(3 * HOUR);
    expect([r.asked.length, r.wakes.length]).toEqual([3, 1]);
    expect(await r.end()).toEqual({ ok: true, url: URL_, fresh: ['New notice'] });
    expect(r.w.view(ID)?.waiting).toBeUndefined();
    await r.after(2 * HOUR);
    expect(r.wakes).toHaveLength(1);
    expect(fs.readFileSync(file(), 'utf8')).not.toContain('New notice');
  });

  it('an advertisement that is another one at the second look wakes nobody, and is known after the second time', async () => {
    const r = rig();
    await r.w.look();
    for (const other of ['Buy hats', 'Buy caps']) {
      r.state.page = page('A\nB\nBuy shoes');
      await r.after(HOUR);
      r.state.page = page(`A\nB\n${other}`);
      await r.after(PAGE_WATCH.CONFIRM_MS);
    }
    expect(r.wakes).toHaveLength(0);
    await r.turn('A\nB\nBuy shoes');
    expect(r.wakes).toHaveLength(0);
  });

  it('news whose second look met an older copy of the page, beside an advertisement, is still told', async () => {
    const r = rig();
    await r.w.look();
    r.state.page = page('A\nB\nNews');
    await r.after(HOUR);
    r.state.page = page('A\nB\nBuy hats');
    await r.after(PAGE_WATCH.CONFIRM_MS);
    await r.turn('A\nB\nNews');
    expect(await r.end()).toMatchObject({ fresh: ['News'] });
  });

  it('news that only the second look found is not lost to what both found', async () => {
    const r = rig();
    await r.w.look();
    r.state.page = page('A\nB\nNotice X');
    await r.after(HOUR);
    r.state.page = page('A\nB\nNotice X\nNotice Y');
    await r.after(PAGE_WATCH.CONFIRM_MS);
    expect(await r.end()).toMatchObject({ fresh: ['Notice X'] });
    await r.after(HOUR);
    await r.after(PAGE_WATCH.CONFIRM_MS);
    expect(await r.end()).toMatchObject({ fresh: ['Notice Y'] });
  });

  it('one odd look does not flip a word, and an empty answer is no page', async () => {
    const r = rig({ ...whole, word: 'in stock' });
    r.state.page = page('Lamp in stock');
    await r.w.look();
    r.state.page = page('Down for maintenance');
    await r.after(HOUR);
    await r.turn('Lamp in stock');
    await r.turn('Lamp in stock');
    expect([r.wakes.length, r.w.view(ID)?.word]).toEqual([0, true]);
    // It went for good, and comes back: that is told.
    await r.turn('Lamp');
    expect([r.wakes.length, r.w.view(ID)?.word]).toEqual([0, false]);
    await r.turn('Lamp in stock');
    expect(r.wakes).toHaveLength(1);
    another();
    const empty = rig();
    empty.state.page = page('');
    await empty.w.look();
    expect([empty.said, empty.w.view(ID)?.lines]).toEqual([['scripts'], undefined]);
  });

  it('a part tells what differs and says now; a word tells its line', async () => {
    const part = rig({ ...whole, part: 'Deadline' });
    part.state.page = page('Deadline\nJan 5');
    await part.w.look();
    expect(part.w.view(ID)?.part).toEqual(['Deadline', 'Jan 5']);
    await part.turn('Deadline\nJan 9');
    expect(await part.end()).toMatchObject({ fresh: ['Jan 9'], differs: ['\u2212 Jan 5', '+ Jan 9'], now: ['Deadline', 'Jan 9'] });
    another();
    const word = rig({ ...whole, word: 'in stock' });
    await word.w.look();
    expect(word.w.view(ID)?.word).toBe(false);
    await word.turn('Lamp\nNow in stock');
    expect(await word.end()).toMatchObject({ word: 'in stock', fresh: ['Now in stock'] });
  });

  it('new look after look: after the fifth once a day, with all there was, and said once', async () => {
    const r = rig();
    await r.w.look();
    for (let i = 0; i < 5; i++) {
      await r.turn(`A\nB\nStory ${'x'.repeat(i + 1)}`);
      await r.end();
    }
    expect([r.wakes.length, r.said, r.w.view(ID)?.busy]).toEqual([5, [], undefined]);
    const woke = clock;
    for (let i = 0; i < 22; i++) await r.turn(`A\nB\nStory ${'y'.repeat(i + 1)}`);
    expect([r.wakes.length, clock - woke < DAY, r.said]).toEqual([5, true, ['busy']]);
    expect(r.w.view(ID)).toMatchObject({ busy: true, waiting: true, held: 'page' });
    for (let i = 0; i < 2; i++) await r.turn('A\nB\nStory z');
    expect([r.wakes.length, r.said]).toEqual([6, ['busy']]);
    const told = await r.end();
    // Also what was gone again by then.
    expect(told.ok && [told.fresh.length, told.fresh[0], told.fresh.at(-1)]).toEqual([23, 'Story y', 'Story z']);
    // Quiet now and then is not quiet.
    for (let i = 0; i < 4; i++) {
      await r.turn(`A\nB\nStory ${'w'.repeat(i + 1)}`);
      await r.after(HOUR);
      await r.after(HOUR);
    }
    expect(r.w.view(ID)?.busy).toBe(true);
    await r.after(HOUR);
    expect(r.w.view(ID)?.busy).toBeUndefined();
  });

  it('while its bot rests, a line pushed past the part has not gone, and what came and went counts though it does not fit', async () => {
    const rest = async (looks: string[][]) => {
      let may = false;
      another();
      const r = rig({ ...whole, part: 'Prices' }, { mayRun: () => may });
      r.state.page = page(looks[0].join('\n'));
      await r.w.look();
      for (const look of looks.slice(1)) await r.turn(look.join('\n'));
      may = true;
      await r.after(HOUR);
      return r.w.shown(ID, (r.wakes[0].reason as { dueAt: number }).dueAt)!;
    };
    const rows = ['Prices', ...Array.from({ length: 40 }, (_, i) => `Row ${String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))}`)];
    const [lamp, table] = [[...rows.slice(0, 29), 'New lamp', ...rows.slice(29)], [...rows.slice(0, 2), 'Table', ...rows.slice(2, 29), 'New lamp', ...rows.slice(29)]];
    const pushed = await rest([rows, lamp, table]);
    expect(pushed).toMatchObject({ pushed: true, some: expect.arrayContaining(['+ Table', '+ New lamp', '\u2193 New lamp']) });
    expect(pushed.some).not.toContain('\u2212 New lamp');
    // Eight long ones fill what is kept; then one comes, and another takes its place.
    const long = Array.from({ length: 8 }, (_, i) => `${String.fromCharCode(97 + i)}${' word'.repeat(99)}`);
    const full = await rest([['Prices'], ['Prices', ...long], ['Prices', ...long, 'Temporary notice'], ['Prices', ...long, 'Final notice']]);
    expect(full.unseen).toBe(true);
    expect(full.some.length + (full.more ?? 0)).toBe(8 + 1 + 2);
  });

  it('only what two looks agree on is told as come and gone, and a long line that was only pushed out hides nothing', async () => {
    let may = false;
    const r = rig({ ...whole, part: 'Prices' }, { mayRun: () => may });
    const looks = (price: string) => ['x', 'yy'].map((b) => page(`Prices\nLamp $${price}\nAd ${b}${price}`));
    [r.state.page] = looks('10');
    await r.w.look();
    for (const price of ['20', '30', '40']) {
      const [one, two] = looks(price);
      r.state.page = one;
      await r.after(HOUR);
      r.state.page = two;
      await r.after(PAGE_WATCH.CONFIRM_MS);
    }
    may = true;
    await r.after(HOUR);
    const told = r.w.shown(ID, (r.wakes[0].reason as { dueAt: number }).dueAt)!;
    expect(told.some).toEqual(expect.arrayContaining(['+ Lamp $20', '\u2212 Lamp $20']));
    expect(told.some.filter((l) => /Ad (?:x|yy)(?:20|30)/.test(l))).toEqual([]);

    another();
    const rows = ['Prices', ...Array.from({ length: 40 }, (_, i) => `${String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))}${'\u9801'.repeat(600)}`)];
    const q = rig({ ...whole, part: 'Prices' });
    q.state.page = page(rows.join('\n'));
    await q.w.look();
    await q.turn([rows[0], 'Short', ...rows.slice(1)].join('\n'));
    expect(q.w.shown(ID, (q.wakes[0].reason as { dueAt: number }).dueAt)).toEqual({ url: whole.url, some: ['+ Short'] });
  });

  it('a long line of a part is shown around what differs in it, and it is said that not all of it is', async () => {
    const r = rig({ ...whole, part: 'Prices' });
    const long = (word: string): string => `${'lamp '.repeat(180)}${word}${' table'.repeat(90)}`;
    r.state.page = page(`Prices\n${long('open')}`);
    await r.w.look();
    await r.turn(`Prices\n${long('closed')}`);
    const { dueAt } = r.wakes[0].reason as { dueAt: number };
    const told = r.w.shown(ID, dueAt)!;
    expect(told).toMatchObject({ unseen: true });
    expect(told.some).toHaveLength(2);
    expect(told.some[0]).toMatch(/^\u2212 \u2026.*lamp open table.*\u2026$/);
    expect(told.some[1]).toMatch(/^\+ \u2026.*lamp closed table.*\u2026$/);
    expect(Math.max(...told.some.map((l) => l.length))).toBeLessThanOrEqual(PAGE_WATCH.LINE_CHARS);
    expect(r.w.forWake(ID, dueAt)).toMatchObject({ ok: true, unseen: true, differs: told.some });
  });

  it('more new lines than are told, or one too long: not all was seen', async () => {
    for (const news of [Array.from({ length: 40 }, (_, i) => `News ${'y'.repeat(i)} ${'word '.repeat(60)}`).join('\n'), 'x'.repeat(900)]) {
      const r = rig();
      await r.w.look();
      await r.turn(`A\nB\n${news}`);
      expect(r.w.shown(ID, (r.wakes[0].reason as { dueAt: number }).dueAt)?.unseen, news.slice(0, 20)).toBe(true);
      another();
    }
    const r = rig();
    await r.w.look();
    await r.turn('A\nB\nNews');
    expect(r.w.shown(ID, (r.wakes[0].reason as { dueAt: number }).dueAt)).toEqual({ url: whole.url, some: ['News'] });
  });

  it('what came to a part and was gone before its turn is among the lines for the owner', async () => {
    let may = false;
    const r = rig({ ...whole, part: 'Prices' }, { mayRun: () => may });
    r.state.page = page('Prices\nLamp');
    await r.w.look();
    await r.turn('Prices\nLamp\nCloses on Friday');
    await r.turn('Prices\nTable');
    // Its bot was off until now.
    expect(r.wakes).toEqual([]);
    may = true;
    await r.after(HOUR);
    const { dueAt } = r.wakes[0].reason as { dueAt: number };
    expect(r.w.shown(ID, dueAt)).toEqual({ url: whole.url, some: ['\u2212 Lamp', '+ Table', '+ Closes on Friday', '\u2212 Closes on Friday'] });
    expect(r.w.shown(ID, dueAt + 1)).toBeNull();
  });

  it('new at most looks and quiet at some: no more than 6 wakes a day, also after a quit; the rest is told with the next one', async () => {
    const r = rig();
    await r.w.look();
    const from = clock;
    for (let i = 0; i < 22; i++) {
      await r.turn(i % 5 === 4 ? 'A\nB' : `A\nB\nStory ${'x'.repeat(i + 1)}`);
      if (r.wakes.at(-1)?.state === 'queued') await r.end();
    }
    expect([clock - from < DAY, r.wakes.length, r.said]).toEqual([true, PAGE_WATCH.WAKES_A_DAY, ['busy']]);
    const again = r.make();
    await again.look();
    expect([r.wakes.length, again.view(ID)?.held]).toEqual([6, 'page']);
    while (r.wakes.length < 7 && clock - from < 2 * DAY) await r.after(HOUR, again);
    const told = again.forWake(ID, (r.wakes[6].reason as { dueAt: number }).dueAt);
    expect(told.ok && told.fresh.length).toBeGreaterThan(8);
    expect(r.said).toEqual(['busy']);
  });

  it('a bot is woken 20 times a day at most, over all its pages', async () => {
    const r = rig();
    r.rows.length = 0;
    for (let i = 0; i < 5; i++) r.rows.push({ id: `r-page0000${i}`, botId: BOT, rule: { url: `https://example${i}.com/`, everyMs: 4 * HOUR }, active: true });
    await r.w.look();
    for (let i = 0; i < 5; i++) {
      r.state.page = page(`A\nB\nStory ${'x'.repeat(i + 1)}`);
      await r.after(4 * HOUR);
      await r.after(PAGE_WATCH.CONFIRM_MS);
      for (const wake of r.wakes) {
        const { routineId, dueAt } = wake.reason as { routineId: string; dueAt: number };
        r.w.forWake(routineId, dueAt);
        wake.state = 'done';
      }
      await r.w.look();
    }
    await r.make().look();
    expect([r.wakes.length, r.said]).toEqual([PAGE_WATCH.BOT_WAKES_A_DAY, ['bot_busy']]);
    expect(r.rows.filter((row) => r.w.view(row.id)?.held === 'bot')).toHaveLength(5);
    for (let i = 0; i < 9; i++) await r.after(HOUR);
    expect(r.wakes).toHaveLength(25);
  });

  it('what is kept for later: a word that came and went, and a part from its first change to its last', async () => {
    const word = rig({ ...whole, word: 'in stock' });
    word.state.page = page('Lamp');
    await word.w.look();
    for (let i = 0; i < 6; i++) {
      await word.turn('Lamp in stock');
      if (i < 5) await word.end();
      await word.turn('Lamp');
    }
    expect(word.wakes).toHaveLength(5);
    while (word.wakes.length < 6 && clock < new Date(2027, 0, 7).getTime()) await word.after(HOUR);
    expect(await word.end()).toMatchObject({ ok: true, word: 'in stock', fresh: ['Lamp in stock'], back: true });
    another();
    const part = rig({ ...whole, part: 'Deadline' });
    part.state.page = page('Deadline\nJan 1');
    await part.w.look();
    for (let i = 2; i < 10; i++) {
      await part.turn(`Deadline\nJan ${i}`);
      if (part.wakes.at(-1)?.state === 'queued') await part.end();
    }
    expect(part.wakes).toHaveLength(5);
    for (let i = 0; i < 24; i++) await part.after(HOUR);
    expect(await part.end()).toMatchObject({ fresh: ['Jan 7', 'Jan 8', 'Jan 9'], differs: ['\u2212 Jan 6', '+ Jan 9'], now: ['Deadline', 'Jan 9'] });
  });

  const MENU = [...'abcdef'].map((c) => `Menu ${c}`).join('\n');
  it('another page at the same address is no change; told after a day, whatever was said before, and begun anew when the owner wants', async () => {
    const r = rig({ ...whole, word: 'in stock', gone: true });
    r.state.page = page(`${MENU}\nLamp in stock`);
    await r.w.look();
    r.state.page = page('Down for maintenance\nBack soon');
    await r.after(HOUR);
    await r.after(PAGE_WATCH.CONFIRM_MS);
    await r.after(HOUR);
    expect([r.wakes.length, r.said, r.w.view(ID)?.trouble, r.w.view(ID)?.word]).toEqual([0, [], 'replaced', true]);
    // The word is still known after a quit.
    const again = r.make();
    await again.look();
    expect(again.view(ID)?.word).toBe(true);
    r.state.page = page(`${MENU}\nLamp in stock`);
    await r.after(DAY);
    expect(r.w.view(ID)?.trouble).toBeUndefined();

    r.state.page = down();
    for (let i = 0; i < 4; i++) await r.after(DAY);
    expect(r.said).toEqual(['unreachable']);
    r.state.page = page('All new\nLamp');
    await r.after(DAY);
    expect(r.said).toEqual(['unreachable']);
    for (let i = 0; i < 3; i++) await r.after(DAY);
    await r.after(DAY, r.make());
    expect([r.said, r.wakes.length]).toEqual([['unreachable', 'replaced'], 0]);
    expect(r.w.anew(ID)).toBe(true);
    await r.after(MIN);
    expect(r.w.view(ID)).toMatchObject({ lookedAt: clock, word: false });
    expect([r.w.view(ID)?.trouble, r.wakes.length]).toEqual([undefined, 0]);
  });

  it('a line that was gone for 30 days is news when it comes back, also when wmux was closed meanwhile; what was there last is not', async () => {
    const r = rig();
    await r.w.look();
    r.state.page = page('A');
    await r.after(HOUR);
    r.state.page = page('A\nB');
    const again = r.make();
    await r.after(40 * DAY, again);
    await r.after(PAGE_WATCH.CONFIRM_MS, again);
    expect(r.wakes).toHaveLength(1);
    expect(again.forWake(ID, (r.wakes[0].reason as { dueAt: number }).dueAt)).toMatchObject({ fresh: ['B'] });
  });

  it('two numbers of a part change, and one of them is another one at the second look: it is told once it stays', async () => {
    const r = rig({ ...whole, part: 'Prices' });
    r.state.page = page('Prices\nSeats left: 12\nBudget $100');
    await r.w.look();
    r.state.page = page('Prices\nSeats left: 9\nBudget $90');
    await r.after(HOUR);
    r.state.page = page('Prices\nSeats left: 8\nBudget $90');
    await r.after(PAGE_WATCH.CONFIRM_MS);
    expect(await r.end()).toMatchObject({ fresh: ['Budget $90'] });
    expect(r.w.view(ID)?.part).toEqual(['Prices', 'Seats left: 12', 'Budget $90']);
    await r.after(HOUR);
    await r.after(PAGE_WATCH.CONFIRM_MS);
    expect(await r.end()).toMatchObject({ fresh: ['Seats left: 8'], differs: ['\u2212 Seats left: 12', '+ Seats left: 8'] });
  });

  it('a redirect is a request too: it waits its minute and is then followed, and one without an end is said', async () => {
    const r = rig();
    const sent: Array<{ url: string; at: number }> = [];
    let to: (url: string) => string | null = (url) => (url === URL_ ? `${URL_}/` : null);
    const w = r.make();
    (w as unknown as { deps: PageWatchDeps }).deps.fetch = (async (start: string, d: { mayFollow: (u: string) => boolean }) => {
      for (let url = start; ;) {
        sent.push({ url, at: clock });
        const next = to(url);
        if (next === null) return r.state.page;
        if (!d.mayFollow(next)) return down('elsewhere');
        url = next;
      }
    }) as never;
    await w.look();
    expect([sent.map((x) => x.url), r.said, w.view(ID)?.trouble]).toEqual([[URL_], [], undefined]);
    await r.after(30_000, w);
    expect(sent).toHaveLength(1);
    await r.after(30_000, w);
    expect([sent.map((x) => x.url), r.said, w.view(ID)?.lines]).toEqual([[URL_, `${URL_}/`], [], 2]);
    // Another host of the same site has a minute of its own.
    to = (url) => (url === URL_ ? 'https://news.example.com/' : null);
    sent.length = 0;
    await r.after(HOUR, w);
    expect([sent.map((x) => x.url), w.view(ID)?.lookedAt]).toEqual([[URL_, 'https://news.example.com/'], clock]);
    to = (url) => `${url}x`;
    sent.length = 0;
    for (let i = 0; i < 3 * 24 * 12; i++) await r.after(5 * MIN, w);
    expect(r.said).toEqual(['redirects']);
    for (let i = 1; i < sent.length; i++) expect(sent[i].at - sent[i - 1].at).toBeGreaterThanOrEqual(PAGE_WATCH.HOST_GAP_MS);
  });

  it('where a redirect led an hour ago is not where it leads now', async () => {
    const r = rig();
    const sent: string[] = [];
    const w = r.make();
    let day = 1;
    (w as unknown as { deps: PageWatchDeps }).deps.fetch = (async (start: string, d: { mayFollow: (u: string) => boolean }) => {
      sent.push(start);
      return start !== URL_ || d.mayFollow(`${URL_}/day-${day}`) ? r.state.page : down('elsewhere');
    }) as never;
    await w.look();
    day = 2;
    await r.after(8 * HOUR, w);
    await r.after(MIN, w);
    expect([sent, w.view(ID)?.lines]).toEqual([[URL_, URL_, `${URL_}/day-2`], 2]);
  });

  it('a change that waits for the next day is over when a turn it was handed to posts late', async () => {
    const told: number[] = [];
    const r = rig(whole, { posted: (_id, dueAts) => dueAts.some((t) => told.includes(t)) });
    await r.w.look();
    for (let i = 0; i < PAGE_WATCH.WAKES_A_DAY; i++) {
      await r.after(HOUR);
      await r.turn(`A\nB\nNews ${'abcdef'[i]}`);
      const last = i === PAGE_WATCH.WAKES_A_DAY - 1;
      if (!last) told.push((r.wakes.at(-1)!.reason as { dueAt: number }).dueAt);
      await r.end(last ? 'interrupted' : 'done');
    }
    expect(r.wakes).toHaveLength(PAGE_WATCH.WAKES_A_DAY);
    await r.after(PAGE_WATCH.AGAIN_MS);
    await r.after(PAGE_WATCH.AGAIN_MS);
    expect([r.said, r.w.view(ID)?.waiting]).toEqual([['busy'], true]);
    told.push((r.wakes.at(-1)!.reason as { dueAt: number }).dueAt);
    await r.after(MIN);
    expect(r.w.view(ID)?.waiting).toBeUndefined();
    await r.after(DAY);
    expect(r.wakes).toHaveLength(PAGE_WATCH.WAKES_A_DAY);
  });

  it('a look the owner asks for is made in the quiet hours too, and told at once; the next ones wait again', async () => {
    const r = rig();
    await r.w.look();
    r.rows[0].quietHours = { start: '00:00', end: '23:59' };
    r.state.page = page('A\nB\nNews');
    await r.after(HOUR);
    expect(r.asked).toHaveLength(1);
    expect(r.w.lookNow(ID)).toBe(true);
    await r.w.look();
    await r.after(PAGE_WATCH.CONFIRM_MS);
    expect([r.asked.length, r.wakes.length]).toEqual([3, 1]);
    await r.end();
    await r.after(2 * HOUR);
    expect(r.asked).toHaveLength(3);
  });

  it('a look the owner asks for in the quiet hours is told though the site made it wait', async () => {
    const r = rig();
    await r.w.look();
    r.rows[0].quietHours = { start: '00:00', end: '23:59' };
    r.state.page = page('A\nB\nNews');
    await r.after(HOUR);
    // The site was asked as often as it may be in an hour.
    const asked = (r.w as unknown as { asked: Map<string, number[]> }).asked;
    asked.set('example.com', Array.from({ length: PAGE_WATCH.HOST_PER_HOUR }, () => clock - 2 * MIN));
    expect(r.w.lookNow(ID)).toBe(true);
    for (let i = 0; i < 80 && r.wakes.length === 0; i += 1) await r.after(MIN);
    expect([r.asked.length, r.wakes.length]).toEqual([3, 1]);
  });

  it('a look asked for that found nothing is over: what comes later waits for the end of the quiet hours', async () => {
    const r = rig();
    await r.w.look();
    clock += MIN;
    expect(r.w.lookNow(ID)).toBe(true);
    await r.after(MIN);
    await r.after(MIN);
    // Another look finds the first sign of a change just before they begin.
    r.state.page = page('A\nB\nNews');
    await r.after(HOUR);
    const asked = r.asked.length;
    r.rows[0].quietHours = { start: '00:00', end: '23:59' };
    await r.after(PAGE_WATCH.CONFIRM_MS);
    await r.after(PAGE_WATCH.CONFIRM_MS);
    expect([r.asked.length, r.wakes.length]).toEqual([asked, 0]);
  });

  it('what a look asked for in the quiet hours found is tried again there when its turn says nothing', async () => {
    const r = rig(whole, { posted: () => false });
    await r.w.look();
    r.rows[0].quietHours = { start: '00:00', end: '23:59' };
    r.state.page = page('A\nB\nNews');
    await r.after(HOUR);
    expect(r.w.lookNow(ID)).toBe(true);
    await r.w.look();
    await r.after(PAGE_WATCH.CONFIRM_MS);
    await r.end('done');
    for (let i = 0; i < 90 && r.wakes.length < 2; i += 1) await r.after(MIN);
    expect(r.wakes).toHaveLength(2);
  });

  it('a look the owner asks for is no second look before its two minutes', async () => {
    const r = rig();
    await r.w.look();
    r.state.page = page('A\nB\nNews');
    await r.after(HOUR);
    clock += MIN;
    expect(r.w.lookNow(ID)).toBe(true);
    await r.w.look();
    expect([r.asked.length, r.wakes.length]).toEqual([3, 0]);
    await r.after(MIN);
    expect([r.asked.length, r.wakes.length]).toEqual([4, 1]);
  });

  it('a wake counts from before it is queued, so that a quit right after does not lose the count; a refused one does not', async () => {
    let atFire = '';
    const r = rig();
    const fire = (r.w as unknown as { deps: PageWatchDeps }).deps.fire;
    (r.w as unknown as { deps: PageWatchDeps }).deps.fire = (id, dueAt) => { atFire = fs.readFileSync(file(), 'utf8'); return fire(id, dueAt); };
    await r.w.look();
    r.state.fires = false;
    await r.turn('A\nB\nNews');
    const woke = () => (JSON.parse(fs.readFileSync(file(), 'utf8')) as { woke: number[] }).woke;
    expect(woke()).toEqual([]);
    r.state.fires = true;
    await r.after(PAGE_WATCH.AGAIN_MS);
    expect(r.wakes).toHaveLength(1);
    fs.writeFileSync(file(), atFire);
    await r.make().look();
    expect([r.wakes.length, woke()]).toEqual([1, [(r.wakes[0].reason as { dueAt: number }).dueAt]]);
  });

  it('a word does not go with the page it stood on, when only a line or two of that are left', async () => {
    const r = rig({ ...whole, word: 'in stock', gone: true });
    r.state.page = page(`${MENU}\nLamp in stock`);
    await r.w.look();
    await r.turn('Menu a\nMenu b\nThis page is not available now');
    expect([r.wakes.length, r.w.view(ID)?.trouble, r.w.view(ID)?.word]).toEqual([0, 'replaced', true]);
    // What the page remembers is counted by its last look, also after a quit.
    const again = r.make();
    r.state.page = page(`${MENU}\nLamp sold out`);
    await r.after(DAY, again);
    await r.after(PAGE_WATCH.CONFIRM_MS, again);
    expect([r.wakes.length, again.view(ID)?.word]).toEqual([1, false]);
  });

  it('a word that is waited for may go with the news it stood in, and is told when it comes again', async () => {
    const r = rig({ ...whole, word: 'earthquake' });
    const news = (w: string) => `${MENU}\n${[...'abcdefghijkl'].map((c) => `${w} ${c}`).join('\n')}`;
    r.state.page = page(news('Monday'));
    await r.w.look();
    await r.turn(`${news('Tuesday')}\nAn earthquake`);
    await r.end();
    await r.turn(news('Wednesday'));
    expect([r.wakes.length, r.w.view(ID)?.trouble, r.w.view(ID)?.word]).toEqual([1, undefined, false]);
    await r.turn(`${news('Thursday')}\nAnother earthquake`);
    expect(r.wakes).toHaveLength(2);
  });

  it('news on a page whose list is all new, below the same menu, is still news', async () => {
    const r = rig();
    const list = (w: string) => `Menu\n${[...'abcdefgh'].map((c) => `${w} ${c}`).join('\n')}`;
    r.state.page = page(list('Old'));
    await r.w.look();
    await r.turn(list('New'));
    expect(await r.end()).toMatchObject({ fresh: [...'abcdefgh'].map((c) => `New ${c}`) });
  });

  it('a whole page that is another one is no news either; a short one may change all its lines', async () => {
    const r = rig();
    r.state.page = page(MENU);
    await r.w.look();
    await r.turn('Are you a robot?');
    expect([r.wakes.length, r.w.view(ID)?.trouble]).toEqual([0, 'replaced']);
    another();
    const short = rig();
    short.state.page = page('Sold out');
    await short.w.look();
    await short.turn('Come in');
    expect(await short.end()).toMatchObject({ fresh: ['Come in'] });
  });

  it('when no site answers, this computer is offline: nothing is counted for three days, and looks go on soon after', async () => {
    const r = rig();
    const other = 'r-page00002';
    r.rows.push({ id: other, botId: BOT, rule: { ...whole, url: 'https://example.net/' }, active: true });
    await r.w.look();
    const down2 = async (ms: number) => { for (let t = 0; t < ms; t += 15 * MIN) await r.after(15 * MIN); };
    r.state.page = down();
    await down2(2 * DAY);
    expect(r.said).toEqual([]);
    r.state.page = page('A\nB');
    await r.after(15 * MIN);
    await r.after(15 * MIN);
    expect([r.w.view(ID)?.trouble, r.w.view(other)?.trouble]).toEqual([undefined, undefined]);
    // Two sites that are gone for good do not stay unsaid.
    r.state.page = down('timeout');
    await down2(5 * DAY);
    expect(r.said).toEqual(['timeout', 'timeout']);
  });

  it('a first look that fails is said at once, also when the other site is down; not when the computer says it is offline', async () => {
    for (const online of [undefined, () => false]) {
      const r = rig(whole, online ? { online } : {});
      await r.w.look();
      r.state.page = down();
      await r.after(HOUR);
      r.rows.push({ id: 'r-page00002', botId: BOT, rule: { ...whole, url: 'https://exmaple.net/' }, active: true });
      await r.after(MIN);
      expect(r.said).toEqual(online ? [] : ['unreachable']);
      another();
    }
  });

  it('one site that is gone is told beside one that answers; the only one is not while the computer says it is offline', async () => {
    const r = rig();
    r.rows.push({ id: 'r-page00002', botId: BOT, rule: { ...whole, url: 'https://example.net/' }, active: true });
    await r.w.look();
    (r.w as unknown as { deps: PageWatchDeps }).deps.fetch = (async (url: string) => (url === URL_ ? down() : page('A\nB'))) as never;
    for (let i = 0; i < 40; i++) await r.after(HOUR);
    expect(r.said).toEqual(['unreachable']);
    another();
    const off = rig(whole, { online: () => false });
    await off.w.look();
    off.state.page = down();
    for (let i = 0; i < 40; i++) await off.after(HOUR);
    expect(off.said).toEqual([]);
  });

  it('a page that cannot be read: at once at the first look, else after three over a day, once; waits grow', async () => {
    const first = rig();
    first.state.page = down('missing');
    await first.w.look();
    await first.after(DAY);
    await first.after(DAY);
    expect(first.said).toEqual(['missing']);
    expect(first.w.view(ID)).toMatchObject({ trouble: 'missing' });
    another();

    const r = rig();
    await r.w.look();
    r.state.page = down();
    await r.after(HOUR);
    const waits: number[] = [];
    while (waits.length < 9) {
      const wait = r.w.view(ID)!.next - clock;
      waits.push(wait);
      if (waits.length === 6) expect(r.said).toEqual([]);
      await r.after(wait);
    }
    expect(waits.map((ms) => ms / MIN)).toEqual([15, 30, 60, 120, 240, 480, 960, 1440, 1440]);
    expect(r.said).toEqual(['unreachable']);
    r.state.page = page('A\nB');
    await r.after(DAY);
    expect([r.w.view(ID)?.trouble, r.wakes.length]).toEqual([undefined, 0]);
    r.state.page = down();
    for (let i = 0; i < 9; i++) await r.after(DAY);
    expect(r.said).toEqual(['unreachable', 'unreachable']);
  });

  it.each([
    ['says nothing without scripts', page('', { scripted: true }), 'scripts'],
    ['lands on a sign-in page', page('Sign in', { url: 'https://example.com/login?next=x' }), 'sign_in'],
    ['lands on one of another name', page('Sign in', { url: 'https://example.com/users/sign_in' }), 'sign_in'],
    ['lands on a form', page('Sign in', { url: 'https://example.com/member/loginForm.do' }), 'sign_in'],
  ])('a page that %s counts as not readable', async (_what, got, why) => {
    const r = rig();
    r.state.page = got;
    await r.w.look();
    expect([r.said, r.w.view(ID)?.lines]).toEqual([[why], undefined]);
  });

  it('the part that is not there, a cut page, and an address that holds a secret', async () => {
    const r = rig({ ...whole, part: 'Deadline' });
    await r.w.look();
    expect(r.said).toEqual(['no_part']);
    another();
    const cut = rig();
    cut.state.page = page('A\nB', { cut: true });
    await cut.w.look();
    expect(cut.w.view(ID)?.cut).toBe(true);
    another();
    const secret = rig({ ...whole, url: 'https://example.com/?t=hunter2' });
    await secret.w.look();
    expect([secret.asked.length, secret.said]).toEqual([0, ['address']]);
  });

  it('follows a redirect on the same site only, and to no address with a secret', async () => {
    const r = rig();
    await r.w.look();
    const may = r.asked[0].mayFollow;
    clock += MIN;
    expect(['https://www.example.com/x', 'https://news.example.com/', 'https://accounts.example.org/', 'https://badexample.com/', 'https://example.com/?t=hunter2'].map(may)).toEqual([true, true, false, false, false]);
  });

  it('one site is asked once a minute and 12 times an hour, over all routines', async () => {
    const r = rig({ ...whole, everyMs: 15 * MIN });
    for (let i = 2; i < 10; i++) r.rows.push({ id: `r-page0000${i}`, botId: BOT, rule: { ...whole, everyMs: 15 * MIN, url: `https://www.example.com/${i}` }, active: true });
    const from = clock;
    for (let i = 0; i < 120; i++) await r.after(30_000);
    const times = r.asked.map((a) => a.at).filter((t) => t <= from + HOUR);
    expect(times.length).toBe(PAGE_WATCH.HOST_PER_HOUR);
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(PAGE_WATCH.HOST_GAP_MS);
  });

  it('with more pages than a site answers in an hour, each gets its turn', async () => {
    const r = rig({ ...whole, everyMs: 30 * MIN });
    for (let i = 10; i < 30; i++) r.rows.push({ id: `r-page000${i}`, botId: BOT, rule: { ...whole, everyMs: 30 * MIN, url: `https://example.com/${i}` }, active: true });
    for (let i = 0; i < 6 * 60; i++) await r.after(MIN);
    expect(new Set(r.asked.map((a) => a.url)).size).toBe(21);
  });

  it('no look in quiet hours, none for a paused routine, and it rests when the bot\'s web is off', async () => {
    const r = rig();
    r.rows[0].quietHours = { start: '12:00', end: '14:00' };
    await r.w.look();
    await r.after(HOUR);
    expect(r.asked).toHaveLength(0);
    await r.after(HOUR);
    expect(r.asked).toHaveLength(1);
    r.rows[0].active = false;
    await r.after(HOUR);
    expect(r.asked).toHaveLength(1);
    r.rows[0].active = true;
    r.state.allowed = null;
    await r.after(HOUR);
    expect([r.asked.length, r.paused]).toEqual([1, []]);
    r.state.allowed = false;
    await r.after(HOUR);
    expect([r.asked.length, r.paused]).toEqual([1, [ID]]);
  });

  it('a pause while the site answers: what it says is not taken', async () => {
    const r = rig();
    let answer!: (p: Page) => void;
    const w = r.make();
    (w as unknown as { deps: PageWatchDeps }).deps.fetch = (() => new Promise((ok) => { answer = ok; })) as never;
    const round = w.look();
    await expect.poll(() => typeof answer).toBe('function');
    r.rows[0].active = false;
    answer(page('A'));
    await round;
    expect(w.view(ID)?.lookedAt).toBeUndefined();
  });

  it('an address mended while the old one was asked: nothing is said of the old one', async () => {
    const r = rig();
    let answer!: (p: Page) => void;
    const w = r.make();
    (w as unknown as { deps: PageWatchDeps }).deps.fetch = (() => new Promise((ok) => { answer = ok; })) as never;
    const round = w.look();
    await expect.poll(() => typeof answer).toBe('function');
    r.rows[0].rule = { ...whole, url: 'https://example.net/' };
    answer(down('missing'));
    await round;
    expect(r.said).toEqual([]);
    r.rows[0].active = false;
  });

  it('after a quit the page is compared with what was remembered: one wake, however long it was off', async () => {
    const r = rig();
    await r.w.look();
    r.state.page = page('A\nB\nNews');
    clock += 10 * DAY;
    const again = r.make();
    await again.look();
    await r.after(PAGE_WATCH.CONFIRM_MS, again);
    await r.after(HOUR, again);
    expect(r.wakes).toHaveLength(1);
  });

  it('a quit before the turn, in it and after it: the change is told, and told once when it was', async () => {
    const r = rig();
    await r.w.look();
    await r.turn('A\nB\nNews');
    const due = () => (r.wakes.at(-1)!.reason as { dueAt: number }).dueAt;
    // Before the turn: the wake is still queued, and its words are read again.
    const second = r.make();
    await second.look();
    expect(r.wakes).toHaveLength(1);
    expect(second.forWake(ID, due())).toMatchObject({ ok: true, fresh: ['News'] });
    await second.look();
    // In the turn: cut by the end of wmux, so a new wake.
    r.wakes[0].state = 'interrupted';
    clock += MIN;
    const third = r.make();
    await third.look();
    expect(r.wakes).toHaveLength(2);
    expect(third.forWake(ID, due())).toMatchObject({ ok: true, fresh: ['News'] });
    await third.look();
    // After it: nothing more.
    r.wakes[1].state = 'done';
    clock += MIN;
    const fourth = r.make();
    await fourth.look();
    await r.after(2 * HOUR, fourth);
    expect(r.wakes).toHaveLength(2);
  });

  it('a wake that cannot be queued or is dropped comes again; a turn the owner cut does not', async () => {
    const r = rig();
    await r.w.look();
    r.state.fires = false;
    await r.turn('A\nB\nNews');
    expect(r.w.view(ID)?.waiting).toBe(true);
    r.state.fires = true;
    await r.after(MIN);
    expect(r.wakes).toHaveLength(0);
    await r.after(PAGE_WATCH.AGAIN_MS);
    expect(r.wakes).toHaveLength(1);
    // Ended untold, again and again: later each time.
    const waits: number[] = [];
    while (waits.length < 4) {
      r.wakes.at(-1)!.state = waits.length % 2 ? 'done' : 'dropped';
      const from = clock;
      const n = r.wakes.length;
      while (r.wakes.length === n) await r.after(MIN);
      waits.push((clock - from) / MIN);
    }
    expect(waits).toEqual([10, 20, 40, 80]);
    const n = r.wakes.length;
    expect(await r.end('interrupted', true)).toMatchObject({ ok: true });
    await r.after(HOUR);
    expect(r.wakes).toHaveLength(n);
  });

  it('a turn cut by the off switch and not by the owner is told again; one that was told is not, however late that is seen', async () => {
    const r = rig();
    await r.w.look();
    await r.turn('A\nB\nNews');
    await r.end('interrupted');
    await r.after(PAGE_WATCH.AGAIN_MS);
    expect(r.wakes).toHaveLength(2);
    // The turn ends while the routine is paused, and the queue forgets its wake.
    r.w.forWake(ID, (r.wakes[1].reason as { dueAt: number }).dueAt);
    r.wakes[1].state = 'done';
    r.rows[0].active = false;
    await r.w.look();
    r.wakes.length = 0;
    clock += 8 * DAY;
    r.rows[0].active = true;
    await r.after(HOUR);
    expect(r.wakes).toHaveLength(0);
  });

  it('a clock that was days ahead and is right again does not hold up the looks', async () => {
    const r = rig();
    clock += 10 * DAY;
    await r.w.look();
    clock -= 10 * DAY;
    await r.w.look();
    expect(r.asked).toHaveLength(2);
  });

  it('a file that cannot be read now is left alone and read later; a broken one gives way to its backup', async () => {
    const r = rig();
    await r.w.look();
    await r.turn('A\nB\nNews');
    fs.writeFileSync(file(), '{"version":1,');
    const again = r.make();
    await again.look();
    expect(again.view(ID)?.lines).toBeGreaterThan(0);
    another();
    fs.mkdirSync(file());
    const shut = r.make();
    await shut.look();
    expect([shut.view(ID)?.trouble, fs.statSync(file()).isDirectory()]).toEqual(['kept', true]);
    // Not for a moment's trouble, and once.
    expect(r.said).toEqual([]);
    for (let i = 0; i < 5; i++) await shut.look();
    expect(r.said).toEqual(['kept']);
  });

  it('a watch that had to start anew says so, once; a new one, and one whose address changed, do not', async () => {
    const r = rig();
    await r.w.look();
    r.rows[0].rule = { ...whole, url: 'https://example.net/' };
    await r.after(HOUR);
    expect(r.said).toEqual([]);
    another();
    fs.writeFileSync(file(), '{"version":1,');
    for (let i = 0; i < 2; i++) await r.make().look();
    expect(r.said).toEqual(['anew']);
  });

  it('a turn that has no such change, or whose bot may not use the web now, gets nothing', async () => {
    const r = rig();
    await r.w.look();
    await r.turn('A\nB\nNews');
    const { dueAt } = r.wakes[0].reason as { dueAt: number };
    expect(r.w.forWake(ID, dueAt + 1)).toEqual({ ok: false });
    r.state.allowed = false;
    expect(r.w.forWake(ID, dueAt)).toEqual({ ok: false });
  });

  it('a page of one line with more values than a call takes arguments is read', async () => {
    const r = rig();
    r.state.page = page(`[${','.repeat(199_999)}`, { cut: true });
    await r.w.look();
    expect([r.w.view(ID)?.lookedAt, r.said]).toEqual([clock, []]);
  });

  it('a page whose reading fails counts as one that cannot be read, and holds up no other', async () => {
    const r = rig();
    const other = 'r-page00002';
    r.rows.push({ id: other, botId: BOT, rule: { ...whole, url: 'https://example.net/' }, active: true });
    await r.w.look();
    const broken = page(null as never);
    const w = r.make();
    (w as unknown as { deps: PageWatchDeps }).deps.fetch = (async (url: string) => (url === URL_ ? broken : page('A\nB'))) as never;
    for (let i = 0; i < 9; i++) await r.after(DAY, w);
    expect([w.view(ID)?.trouble, w.view(other)?.lookedAt, r.said]).toEqual(['not_text', clock, ['not_text']]);
  });

  it('a word that is to go cannot be waited for on a page that is cut: said at the first look, and when it grows later', async () => {
    const rule: PageRule = { ...whole, word: 'Sold out', gone: true };
    const r = rig(rule);
    r.state.page = page('A\nSold out\nB', { cut: true });
    await r.w.look();
    expect([r.said, r.w.view(ID)?.trouble, r.w.view(ID)?.word]).toEqual([['long'], 'long', undefined]);
    // It is short enough by now: that look is the first one.
    r.state.page = page('A\nSold out\nB');
    await r.after(HOUR);
    expect([r.said, r.w.view(ID)?.trouble, r.w.view(ID)?.word]).toEqual([['long'], undefined, true]);
    await r.turn('A\nIn stock\nB');
    expect(r.wakes).toHaveLength(1);
    another();
    const grows = rig(rule);
    grows.state.page = page('A\nSold out\nB');
    await grows.w.look();
    grows.state.page = page('A\nIn stock\nB', { cut: true });
    for (let i = 0; i < 48; i++) await grows.after(HOUR);
    expect([grows.said, grows.wakes.length]).toEqual([['long'], 0]);
    another();
    const comes = rig({ ...whole, word: 'In stock' });
    comes.state.page = page('A\nSold out\nB', { cut: true });
    await comes.w.look();
    expect([comes.said, comes.w.view(ID)?.word]).toEqual([[], false]);
  });

  it('a watch that cannot go on is said after three rounds, once: what is kept cannot be written, or what it asks fails', async () => {
    const stuck = (r: ReturnType<typeof rig>) => [r.said, (r.w.view(ID) as { stuck?: string }).stuck ? true : undefined];
    const r = rig();
    const full = vi.spyOn(fsp, 'mkdir').mockRejectedValue(new Error('no space left'));
    try {
      await r.w.look();
      await r.after(MIN);
      expect(stuck(r)).toEqual([[], undefined]);
      for (let i = 0; i < 5; i++) await r.after(MIN);
      expect(stuck(r)).toEqual([['stuck'], true]);
    } finally {
      full.mockRestore();
    }
    await r.after(MIN);
    expect(stuck(r)).toEqual([['stuck'], undefined]);
    another();
    const unknown = rig(whole, { posted: () => { throw new Error('the cards cannot be read'); } });
    await unknown.w.look();
    await unknown.turn('A\nB\nNews');
    unknown.wakes[0].state = 'interrupted';
    for (let i = 0; i < 4; i++) await unknown.after(MIN);
    expect([...stuck(unknown), unknown.wakes.length]).toEqual([['stuck'], true, 1]);
    another();
    const secrets = rig(whole, { secret: () => { throw new Error('locked'); } });
    for (let i = 0; i < 4; i++) await secrets.after(MIN);
    expect([...stuck(secrets), secrets.asked.length]).toEqual([['stuck'], true, 0]);
  });

  it('a change that no queue takes is said as well, although it is tried later and later', async () => {
    for (const fire of [() => false, () => { throw new Error('no queue'); }]) {
      const r = rig(whole, { fire });
      await r.w.look();
      await r.turn('A\nB\nNews');
      for (let i = 0; i < 30; i++) await r.after(MIN);
      expect([r.said, r.w.view(ID)?.stuck !== undefined]).toEqual([['stuck'], true]);
      another();
    }
    const late = rig();
    await late.w.look();
    late.state.fires = false;
    await late.turn('A\nB\nNews');
    late.state.fires = true;
    for (let i = 0; i < 10; i++) await late.after(MIN);
    expect([late.said, late.wakes.length, late.w.view(ID)?.stuck]).toEqual([[], 1, undefined]);
  });

  it('a card that is written although telling it throws has one key, also after a quit, and is not written for each round', async () => {
    const keys: string[] = [];
    let throws = 4;
    const tell: PageWatchDeps['tell'] = (_id, what) => { keys.push(`${what.kind}:${what.at}`); if (throws-- > 0) throw new Error('after the card'); };
    const r = rig({ ...whole, part: 'P' }, { tell });
    r.state.page = down('missing');
    await r.w.look();
    await r.after(MIN);
    // The third round is another wmux on the same folder.
    const again = r.make();
    for (let i = 0; i < 5; i++) await r.after(MIN, again);
    expect(keys.filter((k) => k.startsWith('unreadable'))).toHaveLength(5);
    expect(new Set(keys.filter((k) => k.startsWith('unreadable'))).size).toBe(1);
  });

  it('what is kept and cannot be read, and that a page began anew, are said also when the first try fails', async () => {
    const first = rig();
    await first.w.look();
    for (const [text, want] of [[JSON.stringify({ version: 2 }), 'newer'], ['{"version":1,"rule":', 'anew']] as const) {
      fs.writeFileSync(file(), text);
      fs.rmSync(`${file()}.bak`, { force: true });
      const said: string[] = [];
      let fails = 1;
      const r = rig(whole, { tell: (_id, what) => {
        if (what.kind === 'first') return;
        if (fails-- > 0) throw new Error('no room yet');
        said.push(what.kind === 'unreadable' ? what.why : what.kind);
      } });
      for (let i = 0; i < 8; i++) await r.after(MIN);
      expect(said).toEqual([want]);
    }
  });

  it('a bot that cannot run now is no refusal: nothing is counted or put off, and its change goes out when it can', async () => {
    let runs = false;
    const r = rig(whole, { mayRun: () => runs } as Partial<PageWatchDeps>);
    r.state.fires = false;
    await r.w.look();
    await r.turn('A\nB\nNews');
    for (let i = 0; i < 60; i++) await r.after(2 * MIN);
    expect([r.said, r.w.view(ID)?.stuck, r.w.view(ID)?.waiting, (JSON.parse(fs.readFileSync(file(), 'utf8')) as { woke: number[] }).woke]).toEqual([[], undefined, true, []]);
    runs = true;
    r.state.fires = true;
    await r.after(MIN);
    expect(r.wakes).toHaveLength(1);
  });

  it('a round that only waits for the site is no better one: what fails after each request is said', async () => {
    const r = rig(whole, { secret: (url) => { if (url.endsWith('/next')) throw new Error('locked'); return false; } });
    (r.w as unknown as { deps: PageWatchDeps }).deps.fetch = (async (_url: string, d: { mayFollow: (u: string) => boolean }) => { d.mayFollow('https://example.com/next'); return r.state.page; }) as never;
    for (let i = 0; i < 12; i++) await r.after(PAGE_WATCH.TICK_MS);
    expect([r.said, r.w.view(ID)?.stuck !== undefined]).toEqual([['stuck'], true]);
  });

  it('what is kept of a routine deleted just before a quit is swept after it, also with no routine left', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const first = rig();
      await first.w.look();
      expect(fs.existsSync(file())).toBe(true);
      let up = false;
      const r = rig(whole, { routines: () => [], ready: () => up });
      r.w.start();
      await vi.advanceTimersByTimeAsync(PAGE_WATCH.START_MS);
      up = true;
      for (const until = Date.now() + 4_000; Date.now() < until && fs.existsSync(file());) { await vi.advanceTimersByTimeAsync(PAGE_WATCH.TICK_MS); await new Promise((d) => setImmediate(d)); }
      expect(fs.existsSync(file())).toBe(false);
      r.w.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('says what it is that goes wrong: the disk, the queue, or the cards', async () => {
    const why = async (r: ReturnType<typeof rig>, page?: string): Promise<unknown> => {
      await r.w.look();
      if (page) await r.turn(page);
      for (let i = 0; i < 40; i++) await r.after(2 * MIN);
      return r.w.view(ID)?.stuck;
    };
    const at = (name: string): { dir: string } => ({ dir: path.join(dir, name) });
    const full = rig(whole, at('a'));
    full.state.fires = false;
    expect(await why(full, 'A\nB\nNews')).toBe('queue');
    const cards = rig(whole, { ...at('b'), tell: () => { throw new Error('the room\'s cards cannot be read'); } });
    expect(await why(cards)).toBe('cards');
    fs.writeFileSync(path.join(dir, 'c'), 'no folder');
    expect(await why(rig(whole, at('c')))).toBe('save');
  });

  it('rounds that follow each other at once are a moment, not three rounds', async () => {
    const r = rig(whole, { secret: () => { throw new Error('locked'); } });
    for (let i = 0; i < 6; i++) await r.w.look();
    expect([r.said, r.w.view(ID)?.stuck]).toEqual([[], undefined]);
    await r.after(MIN);
    expect([r.said, r.w.view(ID)?.stuck !== undefined]).toEqual([['stuck'], true]);
  });

  it('what could not be said is said the next time', async () => {
    const said: string[] = [];
    let up = false;
    const tell: PageWatchDeps['tell'] = (_id, what) => { if (what.kind === 'first') return; if (!up) throw new Error('no room'); said.push(what.kind); };
    const r = rig(whole, { tell });
    r.state.page = down('status');
    await r.w.look();
    up = true;
    await r.after(HOUR);
    await r.after(HOUR);
    expect(said).toEqual(['unreadable']);
    another();
    said.length = 0;
    const often = rig(whole, { tell });
    await often.w.look();
    for (let i = 0; i < PAGE_WATCH.WAKES_A_DAY; i++) {
      await often.after(HOUR);
      await often.turn(`A\nB\nNews ${'abcdef'[i]}`);
      await often.end();
    }
    up = false;
    await often.turn('A\nB\nNews g');
    up = true;
    await often.after(MIN);
    await often.after(MIN);
    expect(said).toEqual(['busy']);
  });

  it('that a page is too long is said also after it could not be read for another reason', async () => {
    const r = rig({ ...whole, word: 'Sold out', gone: true });
    r.state.page = down('status');
    await r.w.look();
    r.state.page = page('A\nSold out', { cut: true });
    for (let i = 0; i < 5; i++) await r.after(HOUR, i < 3 ? r.w : r.make());
    expect(r.said).toEqual(['status', 'long']);
  });

  it('a list of routines that fails for a moment does not end the rounds', async () => {
    const r = rig(whole, { unparsed: () => { throw new Error('not now'); } });
    await r.w.look();
    expect(r.w.view(ID)?.lookedAt).toBe(clock);
  });

  it('a counter that is another one at every look does not make a page busy whose news is months apart', async () => {
    const r = rig();
    let n = 0;
    const look = async (ms: number, news: string) => { r.state.page = page(`A\nB\n${news}\nRate $${n += 1}`); await r.after(ms); };
    await look(0, '');
    for (let i = 0; i < 8; i++) {
      const news = Array.from({ length: i + 1 }, (_, k) => `News ${'abcdefgh'[k]}`).join('\n');
      for (const told of [true, false, false]) {
        await look(DAY, news);
        await look(PAGE_WATCH.CONFIRM_MS, news);
        if (told) await r.end();
      }
    }
    expect([r.wakes.length, r.said, r.w.view(ID)?.busy]).toEqual([8, [], undefined]);
  });

  it('after a turn that the owner stopped, the next change does not wait for the old one\'s delay', async () => {
    const r = rig();
    await r.w.look();
    await r.turn('A\nB\nNews');
    for (let i = 0; i < 4; i++) {
      r.wakes.at(-1)!.state = 'dropped';
      const n = r.wakes.length;
      while (r.wakes.length === n) await r.after(MIN);
    }
    // By now it waits 80 minutes, and the next change is there after 62.
    await r.end('interrupted', true);
    expect(r.wakes).toHaveLength(5);
    await r.turn('A\nB\nNews\nMore');
    expect(r.wakes).toHaveLength(6);
  });

  it('sites that a page sends on to are forgotten an hour later', async () => {
    const r = rig();
    const w = r.make();
    let n = 0;
    (w as unknown as { deps: PageWatchDeps }).deps.fetch = (async (_url: string, d: { mayFollow: (u: string) => boolean }) => { d.mayFollow(`https://x${n += 1}.example.com/`); return r.state.page; }) as never;
    for (let i = 0; i < 20; i++) await r.after(HOUR, w);
    expect([n, (w as unknown as { asked: Map<string, unknown> }).asked.size]).toEqual([20, 2]);
  });

  it('goes on when nobody can be told how a watch stands', async () => {
    const r = rig(whole, { counted: () => { throw new Error('no reader'); } });
    r.w.start();
    await expect.poll(() => (r.w as unknown as { timer: unknown }).timer).not.toBeNull();
    expect(r.w.view(ID)?.lookedAt).toBe(clock);
  });

  it('once it is disposed of, no other page is asked and nothing is taken or handed over', async () => {
    const r = rig();
    r.rows.push({ id: 'r-page00002', botId: BOT, rule: { ...whole, url: 'https://example.net/' }, active: true });
    await r.w.look();
    await r.after(HOUR);
    clock += HOUR;
    const asked: string[] = [];
    let answer!: (p: Page) => void;
    (r.w as unknown as { deps: PageWatchDeps }).deps.fetch = ((url: string) => { asked.push(url); return asked.length > 1 ? Promise.resolve(page('A')) : new Promise((ok) => { answer = ok; }); }) as never;
    const before = r.w.view(ID)?.lookedAt;
    const round = r.w.look();
    await expect.poll(() => asked.length).toBe(1);
    r.w.dispose();
    answer(page('A\nB\nNews'));
    await round;
    expect([asked.length, r.w.view(ID)?.lookedAt, r.wakes.length]).toEqual([1, before, 0]);
  });

  describe('with the queue and a bot that takes its turns', () => {
    /** wmux on the folder `home`: what it has on disk there, and nothing else. */
    const boot = (home: string, site: { text: string }, fails = { left: 0 }) => {
      fs.mkdirSync(path.join(home, 'factory'), { recursive: true });
      const queue = new WakeQueue(wakeQueuePath(home), { now: () => clock });
      queue.load();
      const cards = (): Array<{ routineId: string; dueAt: number; text: string }> => {
        try { return JSON.parse(fs.readFileSync(path.join(home, 'cards.json'), 'utf8')); } catch { return []; }
      };
      let turns = 0;
      const w = new PageWatch({
        dir: path.join(home, 'page-watch'), routines: () => [{ id: ID, botId: BOT, rule: whole, active: true }], unparsed: () => new Set(),
        allowed: () => true, pause: () => undefined, tell: () => undefined, secret: () => false, now: () => clock,
        wakes: () => queue,
        fire: (routineId, dueAt) => queue.enqueue({ botId: BOT, workspaceId: 'ws-1', reason: { kind: 'routine', routineId, dueAt }, priority: 2 }) !== null,
        posted: (routineId, dueAts) => cards().some((c) => c.routineId === routineId && dueAts.includes(c.dueAt)),
        fetch: (async () => page(site.text)) as never,
      });
      all.push(w);
      const turn = async () => {
        const item = queue.next(BOT);
        if (!item || item.reason.kind !== 'routine') return;
        queue.start(item.id);
        turns += 1;
        const told = w.forWake(ID, item.reason.dueAt);
        await w.look();
        if (told.ok) {
          fs.writeFileSync(path.join(home, 'cards.json.new'), JSON.stringify([...cards(), { routineId: ID, dueAt: item.reason.dueAt, text: told.fresh.join() }]));
          await fsp.rename(path.join(home, 'cards.json.new'), path.join(home, 'cards.json'));
        }
        // The model or the network gives up after the post.
        if (told.ok && fails.left > 0) {
          fails.left -= 1;
          queue.retry(item.id);
        } else queue.finish(item.id);
        await queue.flush();
      };
      const live = async (ms: number, step: number) => {
        for (const end = clock + ms; clock < end;) {
          clock += step;
          await w.look();
          if (queue.list().length > 0) await queue.flush();
          await turn();
          await w.look();
        }
      };
      return { w, queue, cards, live, turns: () => turns };
    };

    it('ten looks without a change, and a change the second look does not confirm, queue nothing and take no turn', async () => {
      const site = { text: 'A\nB' };
      const r = boot(path.join(dir, 'home'), site);
      await r.live(11 * HOUR, HOUR);
      site.text = 'A\nB\nGone again';
      await r.live(HOUR, HOUR);
      site.text = 'A\nB';
      await r.live(2 * HOUR, PAGE_WATCH.CONFIRM_MS);
      await r.queue.flush();
      expect([r.queue.list(), JSON.parse(fs.readFileSync(wakeQueuePath(path.join(dir, 'home')), 'utf8')).items, r.turns(), r.cards()]).toEqual([[], [], 0, []]);
    });

    it('a quit between any two writes, from the change to the end of the turn: it is told once', async () => {
      const home = path.join(dir, 'home');
      const site = { text: 'A\nB' };
      const r = boot(home, site);
      await r.w.look();
      site.text = 'A\nB\nNews';
      const copies: Array<{ at: number; to: string }> = [];
      let last = '';
      const keep = () => {
        const now = JSON.stringify(fs.readdirSync(home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => [f.parentPath, f.name, fs.readFileSync(path.join(f.parentPath, f.name), 'utf8')]));
        if (now === last) return;
        last = now;
        const to = path.join(dir, `quit-${copies.length}`);
        fs.cpSync(home, to, { recursive: true });
        copies.push({ at: clock, to });
      };
      const real = fsp.rename.bind(fsp);
      const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => { keep(); await real(from, to); keep(); });
      try {
        await r.live(HOUR + 2 * PAGE_WATCH.CONFIRM_MS, PAGE_WATCH.CONFIRM_MS);
      } finally {
        spy.mockRestore();
      }
      expect(r.cards().map((c) => c.text)).toEqual(['News']);
      // Every step of it is among them.
      const states = copies.map((c) => { try { return JSON.parse(fs.readFileSync(wakeQueuePath(c.to), 'utf8')).items[0]?.state; } catch { return undefined; } });
      for (const state of ['queued', 'running', 'done']) expect(states).toContain(state);
      const end = clock;
      // wmux is off for a minute or for long, or the clock was ahead or is set back.
      const later = [MIN, 10 * DAY, DAY + MIN, -2 * HOUR];
      const queues = ['kept', 'lost', 'backup'] as const;
      for (const [i, copy] of copies.entries()) {
        for (const off of later) {
          for (const queue of queues) {
            clock = copy.at + off;
            const to = `${copy.to}-${queue}-${off}`;
            fs.cpSync(copy.to, to, { recursive: true });
            for (const name of fs.readdirSync(path.join(to, 'factory'))) {
              if (queue === 'lost' || (queue === 'backup' && name === path.basename(wakeQueuePath(to)) && fs.existsSync(`${wakeQueuePath(to)}.bak`))) fs.rmSync(path.join(to, 'factory', name), { recursive: true });
            }
            const next = boot(to, site);
            await next.live(3 * HOUR, HOUR);
            await next.live(2 * DAY, DAY);
            expect(next.cards().map((c) => c.text), `copy ${i} of ${copies.length}, off for ${off / MIN} min, queue ${queue}`).toEqual(['News']);
            fs.rmSync(to, { recursive: true });
          }
        }
      }
      clock = end;
    }, 240_000);

    it('a turn that posts and then fails is not made again, whatever it is tried again for', async () => {
      const home = path.join(dir, 'home');
      const site = { text: 'A\nB' };
      const r = boot(home, site, { left: 2 });
      await r.w.look();
      site.text = 'A\nB\nNews';
      await r.live(6 * HOUR, 30 * MIN);
      expect([r.cards().map((c) => c.text), r.w.view(ID)?.waiting]).toEqual([['News'], undefined]);
      site.text = 'A\nB\nNews\nMore news';
      await r.live(6 * HOUR, 30 * MIN);
      expect(r.cards().map((c) => c.text)).toEqual(['News', 'More news']);
    });
  });

  it('what another run of the routine posts is not this change told', async () => {
    const posts: number[] = [];
    const r = rig(whole, { posted: (_id, dueAts) => posts.some((at) => dueAts.includes(at)) });
    await r.w.look();
    await r.turn('A\nB\nFirst');
    const first = (r.wakes[0].reason as { dueAt: number }).dueAt;
    posts.push(first);
    await r.end();
    await r.turn('A\nB\nFirst\nSecond');
    const second = (r.wakes[1].reason as { dueAt: number }).dueAt;
    r.w.forWake(ID, second);
    // The late result of a worker of the first run comes now; the turn is cut by a quit.
    posts.push(first);
    r.wakes[1].state = 'interrupted';
    const again = r.make();
    await r.after(MIN, again);
    expect(r.wakes).toHaveLength(3);
    const third = (r.wakes[2].reason as { dueAt: number }).dueAt;
    expect(again.forWake(ID, third)).toMatchObject({ ok: true, fresh: ['Second'] });
    // Its second hand-over posts, and the queue knows nothing of either.
    posts.push(third);
    r.wakes.length = 0;
    await r.after(HOUR, again);
    expect([r.wakes.length, again.view(ID)?.waiting]).toEqual([0, undefined]);
  });

  it('another address is begun anew, another interval is not; a look now waits for no time', async () => {
    const r = rig();
    await r.w.look();
    r.rows[0].rule = { ...whole, everyMs: 30 * MIN };
    await r.w.look();
    expect(r.w.view(ID)).toMatchObject({ lines: 2, next: clock + 30 * MIN });
    clock += 2 * MIN;
    expect(r.w.lookNow(ID)).toBe(true);
    await r.w.look();
    expect(r.w.view(ID)?.lookedAt).toBe(clock);
    r.rows[0].rule = { ...whole, url: 'https://example.net/' };
    await r.w.look();
    expect(r.asked.at(-1)?.url).toBe('https://example.net/');
    expect(r.wakes).toHaveLength(0);
  });

  it('what is kept of a routine that is gone goes at the start, with its broken copies; of a row it cannot read it stays', async () => {
    const put = (id: string) => {
      fs.mkdirSync(path.join(dir, 'corrupted'), { recursive: true });
      for (const name of [`${id}.json`, `${id}.json.bak`, `corrupted/${id}.json.1.bak`]) fs.writeFileSync(path.join(dir, name), '{}');
    };
    const kept = () => [...fs.readdirSync(dir), ...fs.readdirSync(path.join(dir, 'corrupted'))].filter((n) => n.startsWith('r-')).sort();
    put('r-gone0001');
    put('r-newer001');
    let unparsed: ReadonlySet<string> | null = null;
    const r = rig(whole, { unparsed: () => unparsed });
    r.rows.length = 0;
    await r.w.look();
    // The list of routines cannot be read now.
    expect(kept()).toHaveLength(6);
    unparsed = new Set(['r-newer001']);
    await r.w.look();
    expect(kept()).toEqual(['r-newer001.json', 'r-newer001.json.1.bak', 'r-newer001.json.bak']);
    // The last one was deleted just before the quit: a start with no routine at all.
    put('r-gone0001');
    const empty = r.make();
    empty.start();
    await expect.poll(kept).toHaveLength(3);
    // A routine that goes later takes its copies with it too.
    r.rows.push({ id: ID, botId: BOT, rule: whole, active: true });
    await r.w.look();
    fs.writeFileSync(path.join(dir, 'corrupted', `${ID}.json.1.bak`), '{}');
    r.rows.length = 0;
    await r.w.look();
    expect(kept()).toHaveLength(3);
  });

  it('what is kept goes with the routine; a newer wmux\'s file is left alone', async () => {
    const r = rig();
    await r.w.look();
    expect(fs.existsSync(file())).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(file()).mode & 0o077).toBe(0);
    const row = r.rows.pop()!;
    await r.w.look();
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.writeFileSync(file(), '{"version":9}');
    r.rows.push(row);
    await r.w.look();
    expect([r.w.view(ID)?.trouble, fs.readFileSync(file(), 'utf8'), r.asked.length]).toEqual(['newer', '{"version":9}', 1]);
  });
});
