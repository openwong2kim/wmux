// Forty questions to a made-up room of 90 days and the work items of its bot:
// which a bot's search answers among its first hits, and which it does not, with
// the reason. A change of the matcher shows here at once what it wins or costs.
// All of it is invented.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { RoomWriter, type RoomSearchPage } from '../roomWriter';
import { searchWords } from '../roomSearchWords';
import { searchItems } from '../savedSearch';
import type { WorkItem } from '../../../shared/botWorkItem';

const DAY = 86_400_000;
const BOT = 'bot-0000000a';
const WS = 'ws1';

/** What was said, by its id: how many days ago, and the words. */
const SAID: Record<string, [number, string]> = {
  kiln: [33, '가마에 새 선반을 넣었어. 다음 점검은 9월이야'],
  glaze: [20, '유약은 매주 금요일 밤에 섞습니다. 보관은 21일입니다.'],
  price: [47, '전시 대관료는 3,480,000원으로 확정했어. 부가세 별도'],
  photo: [52, `도면은 여기 있어: ${'/Users/demo/공방/진열대_도면.pdf'.normalize('NFD')}`],
  draw: [61, 'The shelf was off by two pixels in src/shop/shelf/layout.ts, line 204.'],
  deploy: [12, '방금 배포했어. v5.3.7이고 롤백은 안 했어'],
  socket: [70, 'The sync stopped with ETIMEDOUT (11842) twice, then passed.'],
  move: [40, '공방 이전 날짜는 5월 둘째 주로 하자'],
  notice: [41, '정기휴무 안내를 올렸습니다. 대상은 전체 수강생입니다.'],
  clerk: [28, '노은재 실장님이 예약 담당이야. 문자로만 연락해'],
  long: [35, `${'Looked at the next tray and found nothing odd in it. '.repeat(120)}The odd one is order TR-58213.`],
  potter: [30, '문가람은 격주로 같이 일하는 도예가야. 시안 얘기는 메시지로 보내 줘'],
  oven: [42, 'The spare kiln is called juniper and it is cooled down every Tuesday night.'],
  branch: [18, 'The catalogue release gets cut every other Wednesday from now on.'],
  monday: [72, '다음 달부터는 화요일 수업 없이 일해. 그날은 수업 잡지 말아 줘'],
  mail: [60, '수강생 메일 초안은 항상 존댓말로 써 줘. 반말 섞이면 안 돼'],
  hand: [72, 'From next month Tom Ryu is no longer our contact, 배소율 takes over the account.'],
};

/** Work items, by their id: closed how many days ago, and the words. */
const ITEMS: Record<string, [number, Pick<WorkItem, 'title' | 'doneMeans' | 'note'>]> = {
  'item orders': [50, { title: '주문 목록 페이지 속도 개선', doneMeans: '목록이 1초 안에 뜬다' }],
  'item database': [18, { title: 'Move the pottery-shop database to a new server', note: 'It lives on juniper now. The old one is switched off' }],
};

const NEWER = 'more than ten newer messages hold both words; they are on a later page';
const LANGUAGE = 'the message says it in the other language';
const ELSEWHERE = 'it is in a note, About you or People, which a search does not read';
const WORDS = 'the message says it with other words';
const OLD = 'older than the 90 days a room keeps';

const QUESTIONS: Array<[query: string, find: string | null, missed?: string]> = [
  // two syllables
  ['수업 화요일', 'monday', NEWER], ['선반', 'kiln'], ['배포 롤백', 'deploy'], ['유약', 'glaze'],
  // a particle on the words asked with
  ['가마는 선반', 'kiln'], ['선반을 가마에서', 'kiln'], ['화요일에 수업이', 'monday', NEWER], ['예약은 실장님', 'clerk'], ['수강생에게 메일을 존댓말', 'mail'],
  // a verb's ending
  ['배포한 5.3.7', 'deploy'], ['확정된 대관료', 'price'],
  // spaces
  ['공방이전', 'move'], ['정기 휴무', 'notice'],
  // two languages
  ['etimedout 11842', 'socket'], ['layout.ts shelf', 'draw'], ['spare 가마 juniper', 'oven', LANGUAGE],
  // names
  ['문가람', 'potter'], ['노은재씨', 'clerk'], ['배소율이', 'hand'], ['Tom Ryu', 'hand'],
  // numbers
  ['3,480,000', 'price'], ['3480000원', 'price'], ['11842', 'socket'], ['TR-58213', 'long'], ['v5.3.7', 'deploy'],
  // files
  ['진열대_도면.pdf', 'photo'], ['shelf/layout.ts', 'draw'], ['layout.ts pixels', 'draw'],
  // English
  ['catalogue release wednesday', 'branch'], ['releases Wednesday', 'branch'],
  // a word that only asks
  ['도예가 누구', 'potter'],
  // other words for it
  ['문가람 전화번호 시간', 'potter', WORDS],
  // in a work item
  ['juniper database', 'item database'], ['주문 목록 속도', 'item orders'],
  // in neither
  ['진열 초기화', null, ELSEWHERE], ['pnpm', null, ELSEWHERE], ['보고 결론부터', null, ELSEWHERE], ['문가람 통화', null, ELSEWHERE],
  ['자두색', null, OLD], ['Dalbit Ceramics', null, OLD],
];

/** The everyday talk around them, the same each time. */
function talk(): Array<[number, string]> {
  const ko = ['수업', '화요일', '가마', '재료', '주문', '수강생', '예약', '사진', '안내', '시안', '문자', '전시', '일정', '정리', '배송'];
  const end = ['확인해 줘', '정리했습니다', '다시 볼게', '고쳤습니다', '내일 하자', '끝났습니다'];
  const en = ['order', 'tray', 'shelf', 'release', 'photo', 'mail', 'kiln', 'page', 'draft', 'list'];
  return Array.from({ length: 900 }, (_, i): [number, string] => [
    (i % 89) + 0.5,
    i % 5 === 4 ? `The ${en[i % 10]} ${en[(i * 7 + 3) % 10]} was checked again.` : `${ko[i % 15]} ${ko[(i * 4 + 1) % 15]} ${end[i % 6]}.`,
  ]);
}

it('answers what it answered, and misses what it missed', () => {
  const now = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-questions-'));
  try {
    const old: Array<[string, [number, string]]> = [['plum', [120, '간판 색은 자두색으로 정했어']], ['pilot', [172, 'The first customer is Dalbit Ceramics.']]];
    const rows = [...Object.entries(SAID), ...old, ...talk().map((t, i): [string, [number, string]] => [`talk-${i}`, t])].sort((a, b) => b[1][0] - a[1][0]);
    fs.writeFileSync(path.join(dir, `${WS}.jsonl`), rows.map(([id, [days, text]], i) => JSON.stringify({
      version: 1, id, seq: i + 1, workspaceId: WS, threadId: 'general', kind: 'human', at: now - days * DAY, actor: { kind: 'human' }, title: text.slice(0, 200), ...(text.length > 200 ? { body: text } : {}),
    })).join('\n') + '\n');
    const writer = new RoomWriter({ dir, log: () => undefined });
    const hits = (query: string): string[] => {
      // No time limit: this is about the words.
      const scan = writer.searchFor(BOT, WS, searchWords(query), { clock: () => 0 });
      const r = scan.next();
      if (!r.done) throw new Error('it paused');
      return r.value.hits.map((h) => h.cardId);
    };
    // Two hundred items: those, and the everyday ones around them.
    const items = [
      ...Object.entries(ITEMS).map(([id, [days, words]]) => ({ id, days, words })),
      ...talk().slice(0, 198).map(([days, text], i) => ({ id: `everyday-${i}`, days: days / 2, words: { title: text } })),
    ].map(({ id, days, words }, i): WorkItem & { id: string } => ({
      id, n: i + 1, ...words, status: 'done', revision: 1, links: [], createdAt: now - 80 * DAY, updatedAt: now - days * DAY, closedAt: now - days * DAY, events: [],
    }));
    const saved = (query: string): string[] => searchItems(items, searchWords(query), { now, checkback: false, cardOf: () => null }).found.map((f) => items[f.hit.n - 1].id);
    expect(QUESTIONS).toHaveLength(40);
    const by = (from: (query: string) => string[]) => QUESTIONS.filter(([q, find]) => find !== null && from(q).includes(find)).map(([q]) => q);
    expect(by(hits)).toHaveLength(28);
    expect(by(saved)).toHaveLength(2);
    const answered = by((q) => [...hits(q), ...saved(q)]);
    expect(answered).toEqual(QUESTIONS.filter(([, , missed]) => !missed).map(([q]) => q));
    expect(answered).toHaveLength(30);
    // Those on a later page are there.
    const all = (query: string): string[] => {
      const out: string[] = [];
      for (let before: number | undefined; ;) {
        const r = writer.searchFor(BOT, WS, searchWords(query), { clock: () => 0, limit: 50, ...(before === undefined ? {} : { before }) }).next().value as RoomSearchPage;
        out.push(...r.hits.map((h) => h.cardId));
        if (!r.hasMore) return out;
        before = r.nextBefore;
      }
    };
    for (const [q, find, missed] of QUESTIONS) if (missed === NEWER) expect(all(q), q).toContain(find);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
