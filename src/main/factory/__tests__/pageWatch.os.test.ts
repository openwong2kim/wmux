// A watched page: what counts as changed, when a look goes out, what is said of
// a page that cannot be read, and that a change is neither lost nor told twice.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WakeItem, WakeState } from '../../../shared/wake';
import { PAGE_WATCH, PageWatch, agreed, difference, lineKey, linesOf, remembered, type PageRule, type PageWatchDeps, type WatchedPage } from '../pageWatch';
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
  ])('%s = %s', (a, b) => { expect(lineKey(a)).toBe(lineKey(b)); });

  it.each([
    ['₩39,000', '₩35,000'], ['39,000원', '35,000원'], ['$1299.99', '$1199.99'], ['2099.99 USD', '1999.99 USD'], ['20% off', '30% off'], ['1 299,00 zł', '1 199,00 zł'],
    ['Sold out', 'In stock'], ['January sale', 'February sale'], ['May 2027 was good', 'Maybe 2027 was good'], ['Market 5 opens', 'Decks 5 opens'],
  ])('%s is not %s', (a, b) => { expect(lineKey(a)).not.toBe(lineKey(b)); });
});

describe('what is new on a page', () => {
  const see = (rule: PageRule, before: string, after: string) => {
    const was = linesOf(rule, before);
    const is = linesOf(rule, after);
    if (!was || !is) throw new Error('no part');
    const d = difference(rule, remembered(rule, undefined, was, 0), is);
    return d && { fresh: [...d.fresh.values()], gone: [...d.gone], ...(d.word ? { word: true } : {}) };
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
    expect(linesOf(rule, `Deadline\n${Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n')}`)).toHaveLength(PAGE_WATCH.PART_LINES);
  });

  it('a word: when it comes, or when it goes, never the other way', () => {
    const comes: PageRule = { ...whole, word: 'In  Stock' };
    const goes: PageRule = { ...comes, gone: true };
    expect(see(comes, 'Sold out', 'now in stock!')).toMatchObject({ word: true });
    expect(see(comes, 'in stock', 'Sold out')).toBeNull();
    expect(see(goes, 'in stock', 'Sold out')).toMatchObject({ word: true });
    expect(see(goes, 'Sold out', 'in stock')).toBeNull();
  });

  it('two looks agree on what both found', () => {
    const d = (...lines: string[]) => difference(whole, { known: new Map() }, lines)!;
    expect([...agreed(d('Ad one', 'News'), d('Ad two', 'News'))!.fresh.values()]).toEqual(['News']);
    expect(agreed(d('Ad one'), d('Ad two'))).toBeNull();
    // A counter in a part is another number at each look.
    const part: PageRule = { ...whole, part: 'Seats' };
    const base = { part: ['Seats', 'left: 12'] };
    expect(agreed(difference(part, base, ['Seats', 'left: 9'])!, difference(part, base, ['Seats', 'left: 8'])!)).toBeNull();
    expect(agreed(difference(part, base, ['Seats', 'left: 0'])!, difference(part, base, ['Seats', 'left: 0'])!)?.fresh.size).toBe(1);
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
    const make = () => {
      const w = new PageWatch({
        dir, routines: () => rows, allowed: () => state.allowed, pause: (id) => { paused.push(id); rows[0].active = false; },
        fire: (routineId, dueAt) => {
          if (!state.fires) return false;
          wakes.push({ id: `w-${wakes.length}`, botId: BOT, state: 'queued', reason: { kind: 'routine', routineId, dueAt } } as WakeItem);
          return true;
        },
        wakes: () => ({ enqueue: () => null, list: () => wakes }) as never,
        tell: (_id, what) => said.push(what.kind === 'busy' ? 'busy' : what.why),
        secret: (url) => url.includes('hunter2'),
        fetch: (async (url: string, d: { mayFollow: (u: string) => boolean }) => { asked.push({ url, at: clock, mayFollow: d.mayFollow }); return state.page; }) as never,
        now: () => clock, ...over,
      });
      // Rounds are run by hand here, so its own timer never starts.
      all.push(w);
      return w;
    };
    const w = make();
    /** Time goes on by `ms`, and a round runs at its end. */
    const after = async (ms: number, watch = w) => { clock += ms; await watch.look(); };
    /** One whole look: the regular one, and the second when there is one. */
    const turn = async (text: string) => { state.page = page(text); await after(HOUR); await after(PAGE_WATCH.CONFIRM_MS); };
    const end = async (to: WakeState = 'done') => {
      const wake = wakes.at(-1)!;
      const told = w.forWake(ID, (wake.reason as { dueAt: number }).dueAt);
      wake.state = to;
      await w.look();
      return told;
    };
    return { w, make, state, rows, wakes, said, paused, asked, after, turn, end };
  }
  const file = () => path.join(dir, `${ID}.json`);
  /** Nothing is kept: the next rig begins anew. */
  const another = () => { for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name)); };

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

  it('an advertisement that is another one at the second look wakes nobody, and is known from then on', async () => {
    const r = rig();
    await r.w.look();
    r.state.page = page('A\nB\nBuy shoes');
    await r.after(HOUR);
    r.state.page = page('A\nB\nBuy hats');
    await r.after(PAGE_WATCH.CONFIRM_MS);
    expect(r.wakes).toHaveLength(0);
    await r.turn('A\nB\nBuy shoes');
    expect(r.wakes).toHaveLength(0);
  });

  it('a part tells what it said before and says now; a word tells its line', async () => {
    const part = rig({ ...whole, part: 'Deadline' });
    part.state.page = page('Deadline\nJan 5');
    await part.w.look();
    expect(part.w.view(ID)?.part).toEqual(['Deadline', 'Jan 5']);
    await part.turn('Deadline\nJan 9');
    expect(await part.end()).toMatchObject({ fresh: ['Jan 9'], before: ['Deadline', 'Jan 5'], now: ['Deadline', 'Jan 9'] });
    another();
    const word = rig({ ...whole, word: 'in stock' });
    await word.w.look();
    expect(word.w.view(ID)?.word).toBe(false);
    await word.turn('Lamp\nNow in stock');
    expect(await word.end()).toMatchObject({ word: 'in stock', fresh: ['Now in stock'] });
  });

  it('new look after look: once a day from the fifth on, and said once', async () => {
    const r = rig();
    await r.w.look();
    for (let i = 0; i < 5; i++) {
      await r.turn(`A\nB\nStory ${'x'.repeat(i + 1)}`);
      await r.end();
    }
    expect([r.wakes.length, r.said, r.w.view(ID)?.busy]).toEqual([5, ['busy'], true]);
    const woke = clock;
    for (let i = 0; i < 20; i++) await r.turn(`A\nB\nStory ${'y'.repeat(i + 1)}`);
    expect([r.wakes.length, clock - woke < DAY]).toEqual([5, true]);
    for (let i = 0; i < 6; i++) await r.turn('A\nB\nStory z');
    expect(r.wakes).toHaveLength(6);
    expect(r.said).toEqual(['busy']);
    await r.end();
    for (let i = 0; i < 3; i++) await r.after(HOUR);
    expect(r.w.view(ID)?.busy).toBeUndefined();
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
    cut.state.page = page('A', { cut: true });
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
    r.wakes[0].state = 'dropped';
    await r.after(MIN);
    expect(r.wakes).toHaveLength(2);
    expect(await r.end('interrupted')).toMatchObject({ ok: true });
    await r.after(HOUR);
    expect(r.wakes).toHaveLength(2);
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
