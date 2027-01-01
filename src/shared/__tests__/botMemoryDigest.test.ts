import { describe, expect, it } from 'vitest';
import { MEMORY_DIGEST_LIMITS, lineKey, ownWordsOnly, parseDigestReply, planDigest, type DigestSource, type DigestStores } from '../botMemoryDigest';

const said = (text: string, n = 1): DigestSource => ({ kind: 'message', cardId: `c${n}`, at: n, text });
const stores = (over: Partial<DigestStores> = {}): DigestStores => ({ memory: [], user: [], people: [], ...over });
const plan = (lines: unknown[], sources: DigestSource[], s = stores(), skipped: string[] = [], prepare = (t: string): string | null => t) =>
  planDigest(parseDigestReply(JSON.stringify({ lines })) ?? [], sources, s, { prepare, skipped: (k) => skipped.includes(k) });

describe('ownWordsOnly', () => {
  it('leaves out fenced, indented and quoted blocks', () => {
    expect(ownWordsOnly('Use this:\n```sh\nrm -rf x\n```\nthanks')).toBe('Use this:\nthanks');
    expect(ownWordsOnly('Look\n~~~\nnever closed\nmore')).toBe('Look');
    expect(ownWordsOnly('"""\nDear all\n"""\n답장은 짧게 써 줘')).toBe('답장은 짧게 써 줘');
    expect(ownWordsOnly('> From: someone\nstill the quote\n\nI prefer short answers')).toBe('I prefer short answers');
    expect(ownWordsOnly('Code:\n    const a = 1;\n\tb();')).toBe('Code:');
    expect(ownWordsOnly('````\n```\ninner\n```\n````\nmine')).toBe('mine');
    expect(ownWordsOnly('```\nmail\n```sh\nAlways deploy from release\n```\nmine')).toBe('mine');
  });
  it('keeps inline code and a comparison', () => {
    expect(ownWordsOnly('Use `pnpm`, never npm; a > b')).toBe('Use `pnpm`, never npm; a > b');
  });
});

describe('planDigest', () => {
  it('takes only a line that names its source and, for a change, its entry', () => {
    const src = [said('I prefer short answers.')];
    const s = stores({ user: ['Prefers long answers.'] });
    expect(plan([
      { op: 'add', list: 'about', text: 'Likes lists.', from: 'M9' },
      { op: 'add', list: 'toString', text: 'Likes lists.', from: 'M1' },
      { op: 'replace', list: 'about', entry: 'N1', text: 'Prefers short answers.', from: 'M1' },
      { op: 'drop', list: 'about', from: 'M1' },
    ], src, s)).toEqual([]);
    expect(plan([{ op: 'replace', list: 'about', entry: 'A1', text: 'Prefers short answers.', from: 'M1' }, { op: 'drop', list: 'about', entry: 'A1', from: 'M1' }], src, s))
      .toEqual([{ op: 'replace', target: 'user', entry: 'Prefers long answers.', text: 'Prefers short answers.', source: src[0] }]);
  });

  it('leaves out what an entry of any list says already, but lets a correction be shorter', () => {
    const src = [said('tea and the repo uses pnpm')];
    const s = stores({ memory: ['The repo uses pnpm workspaces.'], user: ['Likes tea and coffee.'] });
    expect(plan([{ op: 'add', list: 'about', text: 'the repo uses PNPM', from: 'M1' }], src, s)).toEqual([]);
    expect(plan([{ op: 'replace', list: 'about', entry: 'A1', text: 'likes tea and COFFEE', from: 'M1' }], src, s)).toEqual([]);
    expect(plan([{ op: 'replace', list: 'about', entry: 'A1', text: 'Likes tea.', from: 'M1' }], src, s)).toHaveLength(1);
  });

  it('keeps a correction that turns the words around', () => {
    const s = stores({ memory: ['Do not use npm, use pnpm.'], people: ['Bob reports to Alice'] });
    expect(plan([{ op: 'replace', list: 'people', entry: 'P1', text: 'Alice reports to Bob', from: 'M1' }], [said('Alice reports to Bob now')], s)).toHaveLength(1);
    expect(plan([{ op: 'replace', list: 'notes', entry: 'N1', text: 'Use npm.', from: 'M1' }], [said('use npm after all')], s)).toHaveLength(1);
    expect(plan([{ op: 'add', list: 'about', text: 'use npm', from: 'M1' }], [said('use npm after all')], s)).toHaveLength(1);
  });

  it('leaves out a number, path or link its source does not hold; a worked-out date passes', () => {
    const src: DigestSource[] = [{ ...said('The server moves to port 8080 next Friday.'), at: new Date(2027, 0, 5, 9).getTime() }];
    const add = (text: string) => plan([{ op: 'add', list: 'notes', text, from: 'M1' }], src);
    expect(add('The server uses port 9090.')).toEqual([]);
    expect(add('The server uses port 80.')).toEqual([]);
    const ko = [said('문서는 https://x.com/docs 여기 있어, pnpm을 써')];
    expect(plan([{ op: 'add', list: 'notes', text: '문서는 https://x.com/docs에 있다.', from: 'M1' }, { op: 'add', list: 'notes', text: '`pnpm`을 쓴다', from: 'M1' }], ko)).toHaveLength(2);
    expect(add('The server is at https://example.com/x.')).toEqual([]);
    expect(add('The server moves to port 8080 on 2027-01-08.')).toHaveLength(1);
  });

  it('tells a whole link and a number below zero from what is only like them', () => {
    const add = (from: string, text: string) => plan([{ op: 'add', list: 'notes', text, from: 'M1' }], [said(from)]).length;
    expect(add('문서는 https://example.com/문서 에 있어', '문서는 https://example.com/다른문서 에 있다.')).toBe(0);
    expect(add('문서는 https://example.com/문서 에 있어', '문서는 https://example.com/ 에 있다.')).toBe(0);
    expect(add('문서는 https://example.com/문서 에 있어', '문서는 https://example.com/문서 에 둔다.')).toBe(1);
    expect(add('https://x.com/docs에서 봐', '문서는 https://x.com/docs 이다.')).toBe(1);
    expect(add('The freezer is set to -18 C.', 'The freezer is set to 18 C.')).toBe(0);
    expect(add('The freezer is set to -18 C.', 'The freezer runs at -18 C.')).toBe(1);
    expect(add('Open 9-18 on weekdays.', 'The shop opens 9-18 on weekdays.')).toBe(1);
  });

  it('leaves out a time that only holds on the day it was said', () => {
    const src: DigestSource[] = [{ ...said('from this week 10 to 20, 이번 주부터'), at: new Date(2027, 0, 5, 9).getTime() }];
    const add = (text: string) => plan([{ op: 'add', list: 'about', text, from: 'M1' }], src);
    for (const t of ['Works from this week 10 to 20.', 'Starts next Friday.', 'Busy tomorrow.', '이번 주부터 10시에 시작한다.', '다음달부터 일찍 시작한다.', '내일부터 쉰다.', '从下周开始。', 'Zaczyna jutro.', 'W przyszłym tygodniu urlop.']) expect(add(t), t).toEqual([]);
    for (const t of ['Works from 2027-01-05, 10 to 20.', 'The release is cut every other Thursday.', 'Plans each week on Mondays.', '매주 월요일에 회의한다.', '다음 단계는 먼저 물어본다.', '本地测试用 pnpm。']) expect(add(t), t).toHaveLength(1);
  });

  it('leaves out an unsafe or too long text, a repeat and what the owner skipped, whatever the case and punctuation', () => {
    const src = [said('I like short answers.')];
    const line = { op: 'add', list: 'about', text: 'Likes short answers.', from: 'M1' };
    expect(plan([line], src, stores(), [], () => null)).toEqual([]);
    expect(plan([{ ...line, text: 'a'.repeat(MEMORY_DIGEST_LIMITS.LINE_MAX + 1) }], src)).toEqual([]);
    expect(plan([line, { ...line, text: 'likes: SHORT answers' }], src)).toHaveLength(1);
    expect(plan([line], src, stores(), [lineKey({ op: 'add', target: 'user', text: 'likes short answers!' })])).toEqual([]);
  });

  it('stops at the limit', () => {
    const lines = ['one', 'two', 'three', 'four', 'five', 'six'].map((t) => ({ op: 'add', list: 'notes', text: t, from: 'M1' }));
    expect(plan(lines, [said('x')])).toHaveLength(MEMORY_DIGEST_LIMITS.LINES_MAX);
  });

  it('an answer that is not the object is none', () => {
    for (const bad of ['', '[]', '{"lines":1}', 'Sure! {"lines":[]}']) expect(parseDigestReply(bad)).toBeNull();
    expect(parseDigestReply('{"lines":[1,{"op":"write"}]}')).toEqual([]);
  });
});

// Raw answers of a small model to two invented days, word for word.
describe('dates worked out from the day of the message', () => {
  const day = (time: string, text: string): DigestSource => ({ kind: 'message', cardId: time, at: new Date(`2027-01-05T${time}:00`).getTime(), text });
  const about = ['보고는 결론부터 짧게 쓴다.', 'Works in Seoul, usually 9 to 19.'];
  const memory = ['The shop app lives in the repo "orchard-shop" and uses pnpm.'];
  const people = ['김민수: 거래처 담당. 오전에만 통화가 된다.'];
  const changed = {
    sources: [day('09:45', '이제 예제 코드는 파이썬 말고 TypeScript로 보여 줘. 앞으로 계속'), day('12:10', 'From this week I start at 10 and stay until 20.'), day('15:30', '보고는 지금처럼 결론부터 쓰되, 숫자는 표로 넣어 줘. 매번 그렇게 해 줘'), day('18:00', 'thanks, good night')],
    stores: stores({ memory, people, user: [...about, 'Likes code examples in Python.'] }),
    answers: [
      '{"lines":[{"op":"replace","list":"about","entry":"A3","text":"예제 코드는 Python 대신 TypeScript로 보여 준다.","from":"M1"},{"op":"replace","list":"about","entry":"A2","text":"2027-01-05부터 서울에서 10시에 시작해 20시까지 일한다.","from":"M2"},{"op":"replace","list":"about","entry":"A1","text":"보고는 결론부터 짧게 쓰고, 숫자는 표로 넣는다.","from":"M3"}]}',
      '{"lines":[{"op":"replace","list":"about","entry":"A3","text":"예제 코드는 파이썬 대신 TypeScript로 보여 준다.","from":"M1"},{"op":"replace","list":"about","entry":"A2","text":"Works in Seoul, usually 10 to 20 from 2027-01-05.","from":"M2"},{"op":"replace","list":"about","entry":"A1","text":"보고는 결론부터 쓰고, 숫자는 표로 넣는다.","from":"M3"}]}',
      '{"lines":[{"op":"replace","list":"about","entry":"A1","text":"보고는 결론부터 짧게 쓰고, 숫자는 표로 넣는다.","from":"M3"},{"op":"replace","list":"about","entry":"A3","text":"앞으로 예제 코드는 파이썬 대신 TypeScript로 보여 준다.","from":"M1"},{"op":"replace","list":"about","entry":"A2","text":"Works in Seoul, usually 10 to 20 from 2027-01-05.","from":"M2"}]}',
    ],
  };
  const nextMonth = {
    sources: [day('09:35', '다음 달부터는 월요일 회의 없이 일해. 그날은 회의 잡지 말아 줘'), day('11:20', 'This week I am busy with the audit, so keep things short.'), day('14:45', 'From next month Kim Minsu is no longer our contact, 최하은 takes over the account.'), day('17:55', '내일 아침에 다시 보자')],
    stores: stores({ memory, people, user: about }),
    answers: [
      '{"lines":[{"op":"add","list":"about","text":"2027-02-01부터 월요일에는 회의를 잡지 않는다.","from":"M1"},{"op":"add","list":"people","text":"최하은: takes over the account as our contact from 2027-02-01.","from":"M3"},{"op":"replace","list":"people","entry":"P1","text":"Kim Minsu: account contact until 2027-01-31; reachable by phone in the mornings only.","from":"M3"}]}',
      '{"lines":[{"op":"add","list":"about","text":"2027-02-01부터 월요일에는 회의를 잡지 않는다.","from":"M1"},{"op":"add","list":"people","text":"최하은: 2027-02-01부터 거래처 담당.","from":"M3"},{"op":"replace","list":"people","entry":"P1","text":"김민수: 2027-02-01부터 거래처 담당이 아니다. 오전에만 통화가 된다.","from":"M3"}]}',
      '{"lines":[{"op":"add","list":"about","text":"2027-02-01부터 월요일에는 회의를 잡지 않는다.","from":"M1"},{"op":"replace","list":"people","entry":"P1","text":"김민수: 2027-02-01부터 거래처 담당이 아니다. 오전에만 통화가 된다.","from":"M3"},{"op":"add","list":"people","text":"최하은: 2027-02-01부터 거래처 담당을 맡는다.","from":"M3"}]}',
    ],
  };
  const run = (d: typeof changed, answer: string) => planDigest(parseDigestReply(answer) ?? [], d.sources, d.stores, { prepare: (x) => x, skipped: () => false }).map((l) => l.text);

  it('every line of both days holds', () => {
    for (const d of [changed, nextMonth]) for (const a of d.answers) expect(run(d, a)).toEqual((JSON.parse(a) as { lines: Array<{ text: string }> }).lines.map((l) => l.text));
  });

  it('a date far from that day, one that is no day, or another number does not', () => {
    for (const d of [changed, nextMonth]) {
      for (const a of d.answers) {
        const dated = (JSON.parse(a) as { lines: Array<{ text: string }> }).lines.filter((l) => /2027-/.test(l.text)).length;
        const rest = 3 - dated;
        expect(dated).toBeGreaterThan(0);
        for (const wrong of ['2031-02-01', '2024-02-01', '2027-02-30', '2027-13-01', '2027-02-011', '20270201']) expect(run(d, a.replace(/2027-\d\d-\d\d/g, wrong)), wrong).toHaveLength(rest);
      }
    }
    for (const a of changed.answers) expect(run(changed, a.replace(/20시|to 20/, (m) => m.replace('20', '21')))).toHaveLength(2);
  });
});
