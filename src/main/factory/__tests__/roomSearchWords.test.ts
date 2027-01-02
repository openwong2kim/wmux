// The words of a bot's search in a made-up room: what a question finds, and
// what a search does with its time. Every name and message here is invented.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ROOM_LIMITS } from '../../../shared/room';
import { RoomWriter, type RoomSearchPage } from '../roomWriter';
import { __resetRedactedSecretsForTesting, setRedactedSecrets } from '../secretRedaction';
import { searchWords, wordStem } from '../roomSearchWords';

const BOT = 'bot-0000000a';
const WS = 'ws1';
let dir = '';
let writer: RoomWriter;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-words-'));
  writer = new RoomWriter({ dir, log: () => undefined });
});
afterEach(() => {
  __resetRedactedSecretsForTesting();
  fs.rmSync(dir, { recursive: true, force: true });
});

const say = (title: string, body?: string) => writer.append({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title, ...(body ? { body } : {}) })!;
/** The whole search, and how often it let others run. */
function run(query: string, opts: Parameters<RoomWriter['searchFor']>[3] = {}): RoomSearchPage & { pauses: number } {
  const scan = writer.searchFor(BOT, WS, searchWords(query), opts);
  for (let pauses = 0; ; pauses += 1) {
    const r = scan.next();
    if (r.done) return { ...r.value, pauses };
  }
}
const found = (query: string) => run(query).hits.map((h) => h.title);

describe('a question finds the message', () => {
  const ROOM = {
    oven: '오븐 온도는 180도로 맞춰 주세요',
    flour: '밀가루를 창고에 넣었습니다. 다음 주문은 4월입니다',
    price: '재료비는 2,340,000원으로 확정했어',
    move: '가게 이전 날짜는 6월 첫째 주야',
    clean: '대청소 안내문을 붙였습니다',
    baker: '한서진 기사님이 반죽 담당이야',
    photo: `사진은 여기 있어: ${'/Users/demo/가게/차림표_봄.png'.normalize('NFD')}`,
    path: 'The label was cut off in src/print/labels/draw.ts, line 31.',
    release: 'The spring menu release moved to Tuesday.',
    version: 'printer-kit 3.8.1 is installed on the shop computer',
    code: 'The printer stopped with E-20931 twice.',
  } as const;
  beforeEach(() => { for (const text of Object.values(ROOM)) say(text); });

  it.each<[string, keyof typeof ROOM | null]>([
    // as it is, two syllables
    ['오븐', 'oven'], ['창고 밀가루', 'flour'],
    // with a particle, an ending or a title on it
    ['오븐은 온도가', 'oven'], ['밀가루가 창고에서', 'flour'], ['재료비를 확정한', 'price'], ['한서진씨', 'baker'], ['기사님에게 반죽을', 'baker'],
    // spaces set another way
    ['가게이전', 'move'], ['대청소안내문', 'clean'],
    // numbers, versions, codes
    ['2340000', 'price'], ['2340000원', 'price'], ['2,340,000', 'price'], ['3.8.1', 'version'], ['E-20931', 'code'], ['20931', 'code'],
    // files, and a name a Mac wrote
    ['차림표_봄.png', 'photo'], ['labels/draw.ts', 'path'], ['draw.ts label', 'path'],
    // mixed, and English
    ['printer-kit을 설치', null], ['releases tuesday', 'release'], ['Spring MENU', 'release'],
    // endings one behind another, behind other letters, and a question's marks
    ['창고에서만 밀가루까지도', 'flour'], ['180도로', 'oven'], ['printer-kit을', 'version'], ['2340000원에', 'price'], ['"오븐" 온도는?', 'oven'],
    ['재료비 확정했나요', 'price'], ['재료비 확정됩니까', 'price'], ['재료비 확정하세요', 'price'], ['재료비 확정되었습니다', 'price'],
    ['E-20931이 뭐야', 'code'], ['3.8.1로 설치', null], ['3.8.1은 installed', 'version'],
    ['재료비 확정하셨나요', 'price'], ['재료비 확정해야', 'price'], ['기사님께 반죽', 'baker'], ['기사님들에게 반죽', 'baker'],
    // a word that only asks
    ['이전 날짜 언제까지', 'move'], ['반죽 누구한테', 'baker'], ['반죽 담당 누구인가요?', 'baker'], ['주문은 몇월이에요', 'flour'], ["what's spring menu", 'release'], ['한서진 씨 반죽', 'baker'], ['반죽 누구 ?', 'baker'],
    ['반죽 누구야', 'baker'], ['who oven', null], ['when spring menu', 'release'],
    // every word must be there, and a longer number is another one
    ['오븐 밀가루', null], ['340000', null], ['2340', null], ['정전', null],
  ])('%s', (query, want) => {
    expect(found(query)).toEqual(want ? [ROOM[want]] : []);
  });

  it('shows the place the words stand at', () => {
    say('긴 글', `${'별일 없었습니다. '.repeat(40)}냉장고 문이 열려 있었습니다.`);
    expect(run('냉장고에').hits[0].snippet).toContain('냉장고 문이');
  });
});

it('cuts an ending only where two syllables are left', () => {
  expect(Object.fromEntries(['서버에서는', '서버', '회의', '나이', '배포했습니다', '확정된', '김하늘님', 'servers', 'files', 'class', 'bus', '3월에', 'api를', 'deploy했어', '30만', '180도', 'v5.3.7은'].map((w) => [w, wordStem(w)]))).toEqual({
    서버에서는: '서버', 서버: '서버', 회의: '회의', 나이: '나이', 배포했습니다: '배포', 확정된: '확정', 김하늘님: '김하늘', servers: 'server', files: 'file', class: 'class', bus: 'bus', '3월에': '3월', 'api를': 'api', 'deploy했어': 'deploy', '30만': '30만', '180도': '180도', 'v5.3.7은': 'v5.3.7',
  });
});

describe('no query holds the main process', () => {
  /** What `fn` gives; a run without an end is cut off and throws. */
  const within = <T,>(ms: number, fn: () => T): T => runInNewContext('fn()', { fn }, { timeout: ms }) as T;
  const file = path.join(__dirname, '..', 'roomSearchWords.ts');
  const patterns: RegExp[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(node)) {
      const [, body, flags] = /^\/(.*)\/([a-z]*)$/s.exec(node.text)!;
      patterns.push(new RegExp(body, flags));
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true));

  it('the cut itself works', () => {
    expect(() => within(200, () => /^(?:a|a)*$/.test(`${'a'.repeat(60)}x`))).toThrow(/timed out/);
    expect(patterns.length).toBeGreaterThan(10);
  });

  it.each(patterns.map((p) => [p.source.slice(0, 40), p] as const))('%s', (_name, pattern) => {
    // Its own endings and marks, each repeated up to the longest query, behind
    // each other one, with a letter at the end that is none of them.
    const pieces = [...new Set([...(pattern.source.match(/[가-힣]+|[a-z]+|[^\sA-Za-z가-힣]/g) ?? []), 'a', '1', ',', ' ', '가'])];
    within(5000, () => {
      for (const lead of ['', ...pieces]) {
        for (const piece of pieces) {
          const long = (lead + piece.repeat(ROOM_LIMITS.SEARCH_QUERY_MAX)).slice(0, ROOM_LIMITS.SEARCH_QUERY_MAX - 1);
          long.search(pattern);
          `${long}x`.search(pattern);
          `${long}뷁`.search(pattern);
        }
      }
    });
  }, 30_000);

  it('a whole query, and a long message with its words', () => {
    for (const query of [`누구${'에서'.repeat(40)}x`, `누구${'에게서'.repeat(40)}x`, '가'.repeat(200), `${'1'.repeat(199)}원`, '은'.repeat(200), `${'하시'.repeat(99)}x`]) {
      within(5000, () => {
        for (const text of ['가 '.repeat(4096), '1,'.repeat(4096), `${'가'.repeat(150)}나`.repeat(50), query.slice(0, -1).repeat(40)]) for (const w of searchWords(query)) { w.near(text); w.typed(text); }
      });
    }
  }, 60_000);
});

it('a name whose last syllable looks like a particle: who was asked for is among the hits, also from beyond the page', () => {
  say('오가은 대리가 회계 담당이야');
  for (let i = 0; i < 12; i += 1) say(`오가윤 대리 ${i}`);
  const page = run('오가은', { limit: 10 });
  // Newest first all through.
  expect(page.hits.map((h) => h.title)).toEqual([...Array.from({ length: 10 }, (_, i) => `오가윤 대리 ${11 - i}`), '오가은 대리가 회계 담당이야']);
  // The paging goes by the page alone.
  expect([page.hasMore, page.nextBefore]).toEqual([true, page.hits[9].seq]);
  // Also with a particle behind the name.
  for (const query of ['오가은이', '오가은에게']) expect(run(query, { limit: 10 }).hits.at(-1)?.title, query).toBe('오가은 대리가 회계 담당이야');
  const rest = run('오가은', { limit: 10, before: page.nextBefore });
  expect([rest.hits.map((h) => h.title), rest.hasMore]).toEqual([['오가윤 대리 1', '오가윤 대리 0', '오가은 대리가 회계 담당이야'], false]);
});

it('a piece of a stored value answers as nonsense does', () => {
  setRedactedSecrets([{ name: 'SHOP_KEY', value: 'walnut-garden-58-lantern' }]);
  say('The key is walnut-garden-58-lantern, keep it');
  say('The key\nis here');
  expect(run('key garden-58')).toEqual(run('key qq-77'));
  expect(found('key')).toEqual(['The key is here', 'The key is [secret:SHOP_KEY], keep it']);
});

it('what is stored as a secret while a search runs is masked in its answer', () => {
  say('The key is walnut-garden-58-lantern');
  for (let i = 0; i < 40; i += 1) say(`message ${i}`);
  let t = 0;
  const scan = writer.searchFor(BOT, WS, searchWords('key'), { clock: () => (t += 3) });
  expect(scan.next().done).toBe(false);
  setRedactedSecrets([{ name: 'SHOP_KEY', value: 'walnut-garden-58-lantern' }]);
  let r = scan.next();
  while (!r.done) r = scan.next();
  expect(r.value.hits.map((h) => h.title)).toEqual(['The key is [secret:SHOP_KEY]']);
});

describe('time', () => {
  /** A clock that goes on by `ms` each time it is looked at. */
  const clock = (ms: number) => { let t = 0; return () => (t += ms); };

  it('lets others run, and ends after its time with how far it got; the next page goes on from there', () => {
    const cards = Array.from({ length: 400 }, (_, i) => say(i === 3 ? 'the plum is here' : `message ${i}`));
    const quick = run('plum', { clock: clock(0) });
    expect([quick.hits.length, quick.pauses, quick.hasMore]).toEqual([1, 0, false]);
    expect(quick).not.toHaveProperty('reached');
    const slow = run('plum', { clock: clock(3) });
    expect(slow.pauses).toBeGreaterThan(5);
    expect(slow).toMatchObject({ hits: [], hasMore: true, reached: expect.any(Number) });
    const seen = new Set<number>();
    let before: number | undefined;
    for (let n = 0; n < 20; n += 1) {
      const page = run('message', { clock: clock(3), limit: 50, ...(before === undefined ? {} : { before }) });
      for (const h of page.hits) seen.add(h.seq);
      if (!page.hasMore) break;
      expect(page.nextBefore).toBeLessThan(before ?? Infinity);
      before = page.nextBefore;
    }
    // No card is passed over, and none comes back.
    expect([...seen].sort((a, b) => a - b)).toEqual(cards.map((c) => c.seq).filter((_, i) => i !== 3));
  });

  it('looks at the clock also over cards the bot does not read, and its paging does not tell of them', () => {
    const first = say('plum first');
    for (let i = 0; i < 300; i += 1) writer.append({ workspaceId: WS, threadId: 'dm:bot-0000000b', kind: 'human', actor: { kind: 'human' }, title: `plum of another ${i}` });
    const near = say('message of today');
    const page = run('plum', { clock: clock(3) });
    expect(page.pauses).toBeGreaterThan(5);
    expect(page).toMatchObject({ hits: [], hasMore: true, nextBefore: near.seq, reached: near.at });
    // It gets there all the same.
    let before = page.nextBefore;
    for (let n = 0; n < 20; n += 1) {
      const next = run('plum', { clock: clock(3), before });
      expect(next.reached ?? null, 'no day of a card it does not read').toBeNull();
      if (next.hits.length > 0) { expect(next.hits.map((h) => h.seq)).toEqual([first.seq]); return; }
      expect(next.nextBefore).toBeLessThan(before);
      before = next.nextBefore;
    }
    throw new Error('the first card was not found');
  });

  it('a page that was full before the time was over says that there may be more', () => {
    for (let i = 0; i < 400; i += 1) say(`서버는 ${i}`);
    const page = run('서버에', { clock: clock(3), limit: 2 });
    expect([page.hits.length, page.hasMore, 'reached' in page, page.nextBefore]).toEqual([2, true, false, page.hits[1].seq]);
    // Also where it had found no other yet.
    for (let i = 0; i < 300; i += 1) say(`message ${i}`);
    for (let i = 0; i < 2; i += 1) say(`가마는 ${i}`);
    const last = run('가마에', { clock: clock(3), limit: 2 });
    expect([last.hits.length, last.hasMore, last.nextBefore]).toEqual([2, true, last.hits[1].seq]);
  });

  it('only its own work counts toward its time, and the whole has an end as well', () => {
    say('plum first');
    for (let i = 0; i < 180; i += 1) say(`message ${i}`);
    /** Each look at the clock is 3 ms of its own work, each pause `others` ms of theirs. */
    const busy = (others: number): RoomSearchPage => {
      let t = 0;
      const scan = writer.searchFor(BOT, WS, searchWords('plum'), { clock: () => (t += 3) });
      for (;;) {
        const r = scan.next();
        if (r.done) return r.value;
        t += others;
      }
    };
    expect(busy(40)).toMatchObject({ hits: [{ title: 'plum first' }], hasMore: false });
    expect(busy(400)).toMatchObject({ hits: [], hasMore: true, reached: expect.any(Number) });
  });

  it('gets on with each page, however slow', () => {
    const cards = Array.from({ length: 60 }, (_, i) => say(`plum ${i}`));
    const seen: number[] = [];
    for (let before = Infinity; ;) {
      const page = run('plum', { clock: clock(100), limit: 50, ...(before === Infinity ? {} : { before }) });
      seen.push(...page.hits.map((h) => h.seq));
      if (!page.hasMore) break;
      expect(page.nextBefore).toBeLessThan(before);
      before = page.nextBefore;
    }
    expect(seen).toEqual(cards.map((c) => c.seq).reverse());
  });

  it('finds a card wherever the time runs out', () => {
    for (let hidden = 0; hidden < 16; hidden += 1) {
      const query = `plum${hidden}x`;
      const card = say(query);
      for (let i = 0; i < hidden; i += 1) writer.append({ workspaceId: WS, threadId: 'dm:bot-0000000b', kind: 'human', actor: { kind: 'human' }, title: 'of another' });
      let before: number | undefined;
      const seen: number[] = [];
      for (let n = 0; n < 60; n += 1) {
        const page = run(query, { clock: clock(50), ...(before === undefined ? {} : { before }) });
        seen.push(...page.hits.map((h) => h.seq));
        if (!page.hasMore) break;
        before = page.nextBefore;
      }
      expect(seen, String(hidden)).toEqual([card.seq]);
    }
  });
});
