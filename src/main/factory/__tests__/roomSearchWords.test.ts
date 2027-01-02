// The words of a bot's search in a made-up room: what a question finds, and
// what a search does with its time. Every name and message here is invented.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    // a word that only asks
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
  expect(Object.fromEntries(['서버에서는', '서버', '회의', '나이', '배포했습니다', '확정된', '김하늘님', 'servers', 'class', 'bus', '3월에'].map((w) => [w, wordStem(w)]))).toEqual({
    서버에서는: '서버', 서버: '서버', 회의: '회의', 나이: '나이', 배포했습니다: '배포', 확정된: '확정', 김하늘님: '김하늘', servers: 'server', class: 'class', bus: 'bus', '3월에': '3월에',
  });
});

it('a name whose last syllable looks like a particle: who was asked for comes first, also from beyond the page', () => {
  say('오가은 대리가 회계 담당이야');
  for (let i = 0; i < 12; i += 1) say(`오가윤 대리 ${i}`);
  const page = run('오가은', { limit: 10 });
  expect(page.hits.map((h) => h.title).slice(0, 2)).toEqual(['오가은 대리가 회계 담당이야', '오가윤 대리 11']);
  // The paging goes by the page alone.
  expect([page.hits.length, page.hasMore, page.nextBefore]).toEqual([11, true, page.hits.at(-1)!.seq]);
  const rest = run('오가은', { limit: 10, before: page.nextBefore });
  expect([rest.hits.map((h) => h.title), rest.hasMore]).toEqual([['오가은 대리가 회계 담당이야', '오가윤 대리 1', '오가윤 대리 0'], false]);
});

it('a piece of a stored value answers as nonsense does', () => {
  setRedactedSecrets([{ name: 'SHOP_KEY', value: 'walnut-garden-58-lantern' }]);
  say('The key is walnut-garden-58-lantern, keep it');
  say('The key\nis here');
  expect(run('key garden-58')).toEqual(run('key qq-77'));
  expect(found('key')).toEqual(['The key is here', 'The key is [secret:SHOP_KEY], keep it']);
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

  it('a page that was full before the time was over says that there may be more', () => {
    for (let i = 0; i < 400; i += 1) say(`서버는 ${i}`);
    const page = run('서버에', { clock: clock(3), limit: 2 });
    expect([page.hits.length, page.hasMore, 'reached' in page, page.nextBefore]).toEqual([2, true, false, page.hits[1].seq]);
  });
});
