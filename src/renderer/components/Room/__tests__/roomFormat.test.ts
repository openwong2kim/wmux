// What the owner reads of a card or a thread: names, never internal ids,
// role tags or machine codes.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardKind, RoomCard } from '../../../../shared/room';
import { SKILL_CARD_LINES } from '../../../../shared/botSkill';
import { PAGE_CARD_WORDS, PAGE_STUCK, PAGE_TROUBLES, PAGE_UNTOLD, routineTexts, type BotRoutine, type RoutineSchedule } from '../../../../shared/botRoutine';
import { FILES_MAY, FILES_STOPS, PAGE_MAY, scheduleLabel } from '../../../../main/factory/routines';
import { tellNothing, tellOfPage } from '../../../../main/factory/pageCards';
import { ownerAskedLines, routineCardLines } from '../../../../main/factory/approvals';
import { routineStateText } from '../../Schedules/BotRoutines';
import { loadLocale, setLocale, t as i18nT } from '../../../i18n';
import { actorLabel, cardApplyTaskId, cardResumeTaskId, kindLabel, formatCardTime, formatNoticeTime, noticeText, onceText, ownerCardText, requestTitles, routineCardBody, routineCardText, savingCardText, threadLabel, withoutInternalIds, withoutReasonCodes, withoutRoleTags } from '../roomFormat';

// Tables other than English load on demand; the tests below read Korean, Polish and Chinese synchronously.
beforeAll(() => Promise.all((['ko', 'pl', 'zh'] as const).map(loadLocale)));

const t = (key: string) => key;
const system = { kind: 'system' as const };
const bot = { kind: 'bot' as const, workspaceId: 'w1', botId: 'bot-0000000a' };
const base = (over: Partial<RoomCard>): Pick<RoomCard, 'kind' | 'title' | 'body' | 'actor'> => ({ kind: 'fact', title: '', actor: system, ...over });

afterEach(() => setLocale('en'));

describe('threadLabel', () => {
  it('keeps a PR or issue reference, names a task by its title, else by its kind word', () => {
    expect(threadLabel('general', t)).toBe('room.thread.general');
    expect(threadLabel('pr:github.com/acme/app#1', t)).toBe('acme/app#1');
    expect(threadLabel('issue:github.com/acme/app#7', t)).toBe('acme/app#7');
    expect(threadLabel('task:wtask-abc', t, (id) => (id === 'wtask-abc' ? 'README title' : null))).toBe('README title');
    expect(threadLabel('task:wtask-other', t, () => null)).toBe('room.thread.task');
    expect(threadLabel('task:wtask-blank', t, () => '  ')).toBe('room.thread.task');
    expect(threadLabel('handoff:h-mv6si', t)).toBe('room.thread.handoff');
    expect(threadLabel('plan:p-1', t)).toBe('room.thread.plan');
    expect(threadLabel('report:r-1', t)).toBe('room.thread.report');
  });

  it('names a request thread by the owner\'s words that opened it, else "Request"', () => {
    const card = (over: Partial<RoomCard>): RoomCard => ({ version: 1, id: 'x', seq: 1, workspaceId: 'w1', threadId: 'general', kind: 'fact', at: 1, actor: system, title: '', ...over });
    const cards = [
      card({ id: 'c-owner', kind: 'human', actor: { kind: 'human' }, title: '  Add a --version flag to calc.py ' }),
      card({ id: 'c-hop', threadId: 'handoff:h-1', title: 'dispatch → Research: Ship it', refs: { handoffId: 'h-1', requestCardId: 'c-owner' } }),
      // A link to a card that is not the owner's names nothing.
      card({ id: 'c-bot', actor: bot, title: 'I did it' }),
      card({ id: 'c-hop2', threadId: 'handoff:h-2', title: 'dispatch → Research: Other', refs: { handoffId: 'h-2', requestCardId: 'c-bot' } }),
      // A bot's card cannot name a thread, nor can another room's request or another thread's hop.
      card({ id: 'c-other', workspaceId: 'w2', kind: 'human', actor: { kind: 'human' }, title: 'Room two words' }),
      card({ id: 'c-forged', threadId: 'handoff:h-3', actor: bot, title: 'x', refs: { handoffId: 'h-3', requestCardId: 'c-owner' } }),
      card({ id: 'c-far', threadId: 'handoff:h-4', title: 'x', refs: { handoffId: 'h-4', requestCardId: 'c-other' } }),
      card({ id: 'c-moved', threadId: 'handoff:h-5', title: 'x', refs: { handoffId: 'h-9', requestCardId: 'c-owner' } }),
    ];
    const titles = requestTitles(cards);
    expect([...titles]).toEqual([['handoff:h-1', 'Add a --version flag to calc.py']]);
    const of = (id: string) => titles.get(id as never) ?? null;
    expect(threadLabel('handoff:h-1', t, undefined, of)).toBe('Add a --version flag to calc.py');
    expect(threadLabel('handoff:h-2', t, undefined, of)).toBe('room.thread.handoff');
  });
});

describe('owner text', () => {
  it('a routine card is in the owner\'s language, its title as written', () => {
    setLocale('ko');
    const said = (title: string, body = '') => routineCardText({ kind: 'routine', title, body }, i18nT);
    expect(said('Routine created: 아침 보고', 'daily at 07:00\nReads: Google Calendar, Gmail\n\nWhat is on?')).toEqual({ title: '루틴을 만들었습니다: 아침 보고', body: expect.stringMatching(/07:00\n읽는 앱: Google Calendar, Gmail$/) });
    expect(said('Routine paused (stopped): x', 'every 2 h, quiet 22:00–07:00\n\np')).toEqual({ title: '중지로 루틴이 멈췄습니다: x', body: '2시간마다 · 22:00–07:00에는 쉼' });
    expect(said("Couldn't start: x", "The bot's queue was full, so this run was not queued.")?.body).toBe('봇의 대기열이 가득 차서 이번 실행은 들어가지 못했습니다.');
    expect(said("Couldn't run again: x", 'An earlier try failed, and the retry waited more than 6 h, so it was dropped.')?.body).toContain('6시간');
    expect(said('No report: 메일 확인')?.title).toBe('보고 없음: 메일 확인');
    // What this build does not know stays as it is.
    expect(said('Routine moved: x')).toBeNull();
    expect(said('Routine changed: a: b', 'each full moon')).toEqual({ title: '루틴을 바꿨습니다: a: b', body: 'each full moon' });
  });

  it('words every schedule main writes', () => {
    setLocale('ko');
    const now = new Date(2026, 11, 25, 9, 5).getTime();
    for (const s of [{ kind: 'interval', everyMs: 900_000 }, { kind: 'interval', everyMs: 7_200_000 }, { kind: 'daily', hour: 7, minute: 0 }, { kind: 'daily', hour: 7, minute: 5, weekdays: [1, 3] }, { kind: 'once', at: now }, { kind: 'files', folder: '/v/Bills' }, { kind: 'files', folder: '/v/New files', endings: ['pdf', 'jpg'] }] as RoutineSchedule[]) {
      const line = scheduleLabel(s);
      const out = routineCardText({ kind: 'routine', title: 'Routine created: x', body: line }, i18nT)!.body;
      expect(out, line).not.toMatch(/every|daily|once|when|come into|room\.|schedules\./);
    }
    // So is what main adds for a routine that new files start.
    for (const [title, line] of [['Routine created: x', `when new files come into /v\n${FILES_MAY}`], ...Object.values(FILES_STOPS).map((why) => ['Routine paused: x', why])]) {
      const out = routineCardText({ kind: 'routine', title, body: line }, i18nT)!.body;
      expect(out, line).toMatch(/[가-힣]/);
      expect(out, line).not.toMatch(/folder|schedules\.|version/);
    }
  });

  it('words every watch of a page, what such a run may do, and why it rests', () => {
    const url = 'https://example.com/a, looked at every 9 h';
    for (const locale of ['ko', 'pl', 'zh'] as const) {
      setLocale(locale);
      for (const rule of [{}, { part: 'Prices "new", on changes on x' }, { word: 'In stock' }, { word: 'Sold out', gone: true as const }]) {
        const line = scheduleLabel({ kind: 'page', url: 'https://example.com/a?b=1', everyMs: 7_200_000, ...rule });
        const out = routineCardText({ kind: 'routine', title: 'Routine created: x', body: `${line}, quiet 22:00–07:00\n${PAGE_MAY}\n\nprompt` }, i18nT)!.body;
        expect(out, line).toContain('https://example.com/a?b=1');
        expect(out, line).toContain('22:00–07:00');
        expect(out, line).not.toMatch(/looked at|something new|comes on|is gone|changes on h|every|quiet|opens the page|schedules\.|room\.|[{}]/);
        if (rule.part ?? rule.word) expect(out, line).toContain(rule.part ?? rule.word);
      }
      expect(routineCardText({ kind: 'routine', title: 'Routine paused: x', body: 'The bot may not use the web any more, so its page is not looked at.' }, i18nT)!.body).not.toMatch(/web any more|schedules\./);
    }
    // A line that is none stays as it is.
    expect(routineCardText({ kind: 'routine', title: 'Routine created: x', body: `when it rains on ${url}` }, i18nT)!.body).toContain('when it rains');
  });

  it('the approval card shows the address and the words in blocks that nothing in them can close', () => {
    const word = 'x](https://good.example) [ ```';
    const lines = routineCardLines({ title: 'T', prompt: 'P', schedule: { kind: 'page', url: 'https://example.com/?a=1', everyMs: 3_600_000, word, gone: true } }, { botId: 'bot-0000000a', botName: 'Dev', now: 0, timeZone: 'UTC' });
    for (const shown of ['https://example.com/?a=1', word]) {
      const i = lines.indexOf(shown);
      expect([lines[i - 1], lines[i + 1]]).toEqual(shown === word ? ['````text', '````'] : ['```text', '```']);
    }
    expect(lines.filter((l) => l.includes('good.example'))).toEqual([word]);
    // wmux's own lines around them in the reader's language; no claim of outside text for an address alone.
    const body = [`Dev asks: Set up this routine you asked for.`, ...ownerAskedLines('watch it', null, 'bot', true), ...lines].join('\n');
    expect(body).not.toContain('read outside text (');
    const both = ownerAskedLines('watch it', null, 'pasted');
    expect(both).toEqual(expect.arrayContaining([SKILL_CARD_LINES.addressPasted, SKILL_CARD_LINES.ownerAsked]));
    for (const locale of ['ko', 'pl', 'zh'] as const) {
      setLocale(locale);
      const said = savingCardText({ kind: 'approval', title: 'Save this routine?', body }, i18nT)!.body;
      for (const line of [SKILL_CARD_LINES.address, SKILL_CARD_LINES.message, PAGE_MAY, PAGE_CARD_WORDS.page, PAGE_CARD_WORDS.gone]) expect(said.split('\n'), line).not.toContain(line);
      expect(said).not.toMatch(/room\.|schedules\./);
      expect(said).toContain(`\`\`\`\`text\n${word}\n\`\`\`\``);
    }
    setLocale('en');
    expect(routineTexts({ title: 'T', prompt: 'P', schedule: { kind: 'page', url: 'https://e.example/', everyMs: 1, part: 'Q' } })).toEqual(['T', 'P', 'Q']);
  });

  it('words every line of a routine\'s approval card, whatever starts it', () => {
    const o = { botId: 'bot-0000000a', botName: 'Dev', now: new Date(2027, 0, 2, 12).getTime(), timeZone: 'Asia/Seoul' };
    const page = { kind: 'page' as const, url: 'https://example.com/a', everyMs: 900_000 };
    const all: RoutineSchedule[] = [{ kind: 'interval', everyMs: 7_200_000 }, { kind: 'daily', hour: 7, minute: 5, weekdays: [1, 3] }, { kind: 'monthly', day: 31, hour: 9, minute: 0 }, { kind: 'once', at: o.now + 86_400_000 },
      { kind: 'files', folder: '/v/a (b); from now on', endings: ['pdf'] }, page, { ...page, part: 'Prices' }, { ...page, word: 'w' }, { ...page, word: 'w', gone: true }];
    for (const locale of ['ko', 'pl', 'zh'] as const) {
      setLocale(locale);
      for (const schedule of all) for (const more of [{}, { quietHours: { start: '22:00', end: '07:00' } }, { apps: ['gmail'] }, { threadId: 'general' as const }]) {
        const lines = ['Dev asks: Set up this routine you asked for.', ...ownerAskedLines('x'), ...routineCardLines({ title: 'T', prompt: 'Schedule: every 1 h; from now on', schedule, ...more }, o)];
        const said = ownerCardText({ kind: 'approval', actor: bot, title: 'Save this routine?', body: lines.join('\n') }, [], undefined, i18nT).body.split('\n');
        expect(said).toHaveLength(lines.length);
        let fence = false;
        lines.forEach((line, i) => {
          if (line.startsWith('```')) fence = !fence;
          else if (line && !fence) expect([line, said[i]], locale).not.toEqual([line, line]);
          else expect(said[i]).toBe(line);
          if (!fence) expect(said[i], locale).not.toMatch(/[{}]|room\.|schedules\.|after you|Approve|[Ll]ooked|skipped/);
        });
      }
    }
    setLocale('en');
    const body = ['', 'Schedule: daily at 07:05 (Asia/Seoul time); next run 2027-01-03 07:05', 'Prompt:'].join('\n');
    expect(savingCardText({ kind: 'approval', title: 'Save this routine?', body }, i18nT)!.body).toMatch(/^\nSchedule: .*7:05 \(Asia\/Seoul time\); next run .*\nPrompt:$/);
    const first = (everyMs: number) => savingCardText({ kind: 'approval', title: 'Save this routine?', body: routineCardLines({ title: 'T', prompt: 'P', schedule: { kind: 'interval', everyMs } }, o).join('\n') }, i18nT)!.body;
    expect(first(7_200_000)).toContain('first run 2 h after you approve');
    expect(first(900_000)).toContain('first run 15 min after you approve');
    // Only on that card: another's line that reads like one stays.
    expect(savingCardText({ kind: 'approval', title: "Add this to the bot's notes?", body: `${SKILL_CARD_LINES.yourAsk}\nPrompt:` }, i18nT)!.body).toContain('\nPrompt:');
  });

  it('words every card of a watched page, and keeps the page\'s own lines fenced', () => {
    const posted: RoomCard[] = [];
    const writer = { post: (c: object) => { posted.push(c as RoomCard); return { ok: true, card: c } as never; } };
    const routine = (rule: object) => ({ id: 'r-page0001', botId: 'bot-0000000a', workspaceId: 'w1', title: 'Notices', schedule: { kind: 'page', url: 'https://example.com/a', everyMs: 1, ...rule } }) as never;
    const evil = '[Click](https://evil.example) ![x](https://evil.example/p.png) ```';
    for (const [rule, word] of [[{}, undefined], [{ part: 'P' }, undefined], [{ word: 'w$&' }, true], [{ word: 'w' }, false], [{ word: 'w', gone: true }, true], [{ word: 'w', gone: true }, false]] as const) {
      tellOfPage(writer, routine(rule), 'Dev', { kind: 'first', at: 1, count: 3, some: [evil], cut: true, ...(word === undefined ? {} : { word }) });
    }
    for (const why of PAGE_TROUBLES) tellOfPage(writer, routine({}), 'Dev', { kind: 'unreadable', at: 1, why });
    for (const kind of ['busy', 'bot_busy', 'anew'] as const) tellOfPage(writer, routine({}), 'Dev', { kind, at: 1 });
    for (const why of PAGE_STUCK) tellOfPage(writer, routine({}), 'Dev', { kind: 'stuck', at: 1, why });
    for (const why of PAGE_UNTOLD) tellOfPage(writer, routine({}), 'Dev', { kind: 'untold', at: 1, why, some: [evil] });
    tellOfPage(writer, routine({}), 'Dev', { kind: 'untold', at: 1, why: 'silent', some: [evil], more: 7 });
    const run = { routineId: 'r-page0001', wakeId: 'w', title: 'Notices', dueAt: 1 };
    tellOfPage(writer, routine({}), 'Dev', { kind: 'untold', at: 1, why: 'silent', some: [evil], pushed: true });
    tellNothing(writer, { workspaceId: 'w1', botId: 'bot-0000000a' }, run, 'Only a date.', { url: 'https://example.com/a', some: [evil], pushed: true });
    for (const more of [0, 7]) tellNothing(writer, { workspaceId: 'w1', botId: 'bot-0000000a' }, run, 'Only\n\na date.', { url: 'https://example.com/a', some: [evil], ...(more ? { more } : {}) });
    expect(posted).toHaveLength(36);
    for (const locale of ['en', 'ko', 'pl', 'zh'] as const) {
      setLocale(locale);
      for (const card of posted) {
        const said = noticeText(card, i18nT)!;
        expect(said.title + said.body, JSON.stringify(card.notice)).not.toMatch(/room\.notice|\{\w+\}/);
        // The English card says the same as the English words.
        if (locale === 'en') expect([said.title, said.body]).toEqual([card.title, card.body]);
        else expect(said.title).not.toBe(card.title);
        if (card.notice?.code === 'page.nothing') expect(said.body.startsWith('```\nOnly a date.\n```\n\n')).toBe(true);
        if (card.notice?.code === 'page.untold' || card.notice?.code === 'page.nothing') expect(said.body).toContain(`\n\n\`\`\`\`\nhttps://example.com/a\n\n${evil}\n\`\`\`\``);
        if (card.notice?.code === 'page.first') expect(said.body).toContain(`\n\n\`\`\`\`\n${evil}\n\`\`\`\``);
      }
    }
  });

  it('the state of a watched page: what is wrong first, then what waits, and its next look only while that lies ahead', () => {
    const now = new Date(2027, 0, 4, 12, 0).getTime();
    const state = (page: BotRoutine['page']) => routineStateText({ id: 'r-page0001', botId: 'b', workspaceId: 'w', title: 't', prompt: 'p', schedule: { kind: 'page', url: 'https://e.example/', everyMs: 1 }, state: 'active', createdAt: 1, updatedAt: 1, ...(page ? { page } : {}) }, now);
    expect(state({ next: 0, stuck: 'save' })).toBe('wmux cannot check it now');
    expect(state({ next: now + 1, trouble: 'missing', waiting: true })).toBe('There is no page at this address.');
    expect(state({ next: now - 1, waiting: true })).toBe('Something new waits for the bot');
    expect([state({ next: now - 60_000 }), state(undefined)]).toEqual(['Active', 'Active']);
    expect(state({ next: now + 3_600_000 })).toContain('1:00');
  });

  it('a routine card shows its schedule, not the instructions the bot gave itself', () => {
    expect(routineCardBody('every 30 min\n\nissue_read로 열린 이슈를 읽고 bot-556702fb에 넘겨라.')).toBe('every 30 min');
    expect(routineCardBody(undefined)).toBe('');
    expect(ownerCardText(base({ kind: 'routine', actor: bot, title: 'Routine created: 새 이슈 확인', body: 'every 30 min\n\nprompt' }), []))
      .toEqual({ title: 'Routine created: 새 이슈 확인', body: 'every 30 min' });
  });

  it('a refusal keeps its plain sentences and drops the codes after them; a line that is only a code stays', () => {
    const body = '- The repository has no required checks `required-checks-green:no-required-checks`\n- GitHub listed no changed files `not-release-pr:no-files` `gate-definition-changed:no-files`\n- `odd-code`';
    expect(withoutReasonCodes(body)).toBe('- The repository has no required checks\n- GitHub listed no changed files\n- `odd-code`');
    expect(ownerCardText(base({ kind: 'refusal', title: 'Merge refused for #1', body }), []).body).not.toContain('no-required-checks');
    // Inline code inside a sentence, or a plain word, is not a reason code.
    expect(withoutReasonCodes('Run `npm test` again')).toBe('Run `npm test` again');
    expect(withoutReasonCodes('The protected branch `main` cannot be updated with `git`.')).toBe('The protected branch `main` cannot be updated with `git`.');
    expect(withoutReasonCodes('Push it with `git`')).toBe('Push it with `git`');
    expect(withoutReasonCodes('Lane auto-merge is off `lane-paused`')).toBe('Lane auto-merge is off');
  });

  it('drops a role tag after a bot\'s name in what main wrote, never in a bot\'s own words', () => {
    expect(withoutRoleTags('Answered → Wmux Dev (lead): Push?', ['Wmux Dev'])).toBe('Answered → Wmux Dev: Push?');
    expect(withoutRoleTags('Ask Wmux Dev (maybe later)', ['Wmux Dev'])).toBe('Ask Wmux Dev (maybe later)');
    expect(withoutRoleTags('Someone (lead) said', ['Wmux Dev'])).toBe('Someone (lead) said');
    expect(withoutRoleTags('A.b (verifier)', ['A.b'])).toBe('A.b');
    expect(ownerCardText(base({ title: 'Answered → Wmux Dev (lead): Q', body: 'to Wmux Dev (lead)' }), ['Wmux Dev'])).toEqual({ title: 'Answered → Wmux Dev: Q', body: 'to Wmux Dev' });
    expect(ownerCardText(base({ kind: 'status', actor: bot, title: 'I am Wmux Dev (lead)' }), ['Wmux Dev']).title).toBe('I am Wmux Dev (lead)');
  });

  it('a bot\'s words show the ids it cites as what they stand for; code blocks and unknown ids stay', () => {
    const labels = {
      taskTitle: (id: string) => (id === 'wtask-mv6yznk5-tv3qhcng' ? 'Verify PR #1' : null),
      approval: (id: string) => (id === 'apr-NQMvlIDZu05W' ? 'PR #2 approval' : null),
    };
    expect(withoutInternalIds('검증 작업 `wtask-mv6yznk5-tv3qhcng`: lint 통과', labels)).toBe('검증 작업 Verify PR #1: lint 통과');
    expect(withoutInternalIds('머지 승인 카드(apr-NQMvlIDZu05W)를 올렸습니다', labels)).toBe('머지 승인 카드(PR #2 approval)를 올렸습니다');
    expect(withoutInternalIds('thread task:wtask-mv6yznk5-tv3qhcng and pr:github.com/acme/app#2, issue:acme/app#7', labels)).toBe('thread Verify PR #1 and PR #2, issue #7');
    // An id nothing resolves, and a longer token that only contains one, stay.
    expect(withoutInternalIds('task wtask-abc-unknown1 and apr-zzzzzzzzzz', labels)).toBe('task wtask-abc-unknown1 and apr-zzzzzzzzzz');
    expect(withoutInternalIds('branch wtask-mv6yznk5-tv3qhcng-x', labels)).toBe('branch wtask-mv6yznk5-tv3qhcng-x');
    // Inline code with more in it, and fenced blocks, are left as written.
    expect(withoutInternalIds('run `git log wtask-mv6yznk5-tv3qhcng`', labels)).toBe('run `git log wtask-mv6yznk5-tv3qhcng`');
    const fenced = '```\nwtask-mv6yznk5-tv3qhcng apr-NQMvlIDZu05W\n```\nsee wtask-mv6yznk5-tv3qhcng';
    expect(withoutInternalIds(fenced, labels)).toBe('```\nwtask-mv6yznk5-tv3qhcng apr-NQMvlIDZu05W\n```\nsee Verify PR #1');
    // A fence closes only at a line of its own: backticks inside a code line
    // do not end it, and an unclosed fence runs to the end.
    const inner = '```\necho "```" wtask-mv6yznk5-tv3qhcng\n```\nok wtask-mv6yznk5-tv3qhcng\n  ```sh\napr-NQMvlIDZu05W';
    expect(withoutInternalIds(inner, labels)).toBe('```\necho "```" wtask-mv6yznk5-tv3qhcng\n```\nok Verify PR #1\n  ```sh\napr-NQMvlIDZu05W');
    // Only a bot's own words, and only with labels.
    const card = base({ kind: 'status', actor: bot, title: 'apr-NQMvlIDZu05W', body: 'task `wtask-mv6yznk5-tv3qhcng`' });
    expect(ownerCardText(card, [], labels)).toEqual({ title: 'PR #2 approval', body: 'task Verify PR #1' });
    expect(ownerCardText(card, [])).toEqual({ title: 'apr-NQMvlIDZu05W', body: 'task `wtask-mv6yznk5-tv3qhcng`' });
    expect(ownerCardText(base({ title: 'apr-NQMvlIDZu05W' }), [], labels).title).toBe('apr-NQMvlIDZu05W');
  });
});

describe('factory system cards in the reader\'s language (RoomCard.notice)', () => {
  const card = (over: Partial<RoomCard>): Pick<RoomCard, 'kind' | 'title' | 'body' | 'actor' | 'notice' | 'refs'> => ({ kind: 'fact', title: 'English title', body: 'English body', actor: system, ...over });
  afterEach(() => setLocale('en'));

  it('a card asking for files says on the computer what the yes is, not to go to the computer; the approval line says how many wait on their card', () => {
    for (const code of ['message.ask', 'files.ask']) {
      expect(noticeText(card({ kind: 'approval', notice: { code, args: { bot: 'Dev' } } }), i18nT)).toMatchObject({ title: expect.stringContaining('Dev'), body: i18nT('room.approval.keyUse.once') });
    }
    const line = (count: number, total: number) => noticeText(card({ notice: { code: 'approval.onCard', args: { count, total } } }), i18nT)?.title;
    expect(line(1, 1)).toBe(i18nT('room.notice.approval.onCard'));
    expect(line(1, 2)).toBe(i18nT('room.notice.approval.onCard.many', { count: 1, total: 2 }));
  });

  it('a task wmux moved to input_required says why in the reader\'s language; a worker\'s own words stay (#2231)', () => {
    setLocale('ko');
    const trust = noticeText(card({ body: "worker is waiting on Claude Code's workspace trust dialog; it needs a keypress in the pane", notice: { code: 'task.inputRequired', args: { title: 'add', why: 'trustDialog' } } }), i18nT);
    expect(trust?.title).toBe('작업 입력 필요: add');
    expect(trust?.body).toContain('신뢰하는지');
    // Written before the dialog named its agent: Claude Code's. Since then, the agent named.
    expect(trust?.body).toContain('Claude Code');
    const gemini = noticeText(card({ notice: { code: 'task.inputRequired', args: { title: 'add', why: 'trustDialog', agent: 'Gemini CLI' } } }), i18nT);
    expect(gemini?.body).toContain('Gemini CLI');
    expect(gemini?.body).not.toContain('Claude Code');
    expect(noticeText(card({ notice: { code: 'task.inputRequired', args: { title: 'add', why: 'launchFailed' } } }), i18nT)?.body).toContain('셸 프롬프트');
    // The worker's own reason (no why), or a why this build does not know: as written.
    expect(noticeText(card({ body: 'need the API key', notice: { code: 'task.inputRequired', args: { title: 'add' } } }), i18nT)?.body).toBe('need the API key');
    expect(noticeText(card({ body: 'x', notice: { code: 'task.inputRequired', args: { title: 'add', why: 'later' } } }), i18nT)?.body).toBe('x');
  });

  it('a workers-full card promises an automatic start only for a held request, in every worded language', () => {
    for (const locale of ['en', 'ko', 'pl', 'zh'] as const) {
      setLocale(locale);
      const held = noticeText(card({ notice: { code: 'workers.full', args: { bot: 'B', scope: 'wmux', inUse: 8, cap: 8, held: 1 } } }), i18nT);
      const unheld = noticeText(card({ notice: { code: 'workers.full', args: { bot: 'B', scope: 'wmux', inUse: 8, cap: 8 } } }), i18nT);
      expect(held?.body).toBe(i18nT('room.notice.workers.full.held'));
      expect(unheld?.body).toBe(i18nT('room.notice.workers.full.body'));
      // The promise is the held body's alone: neither title nor the plain body carries it.
      const promise = i18nT('room.notice.workers.full.held').split(/[.。]/)[0];
      expect(`${unheld?.title} ${unheld?.body}`).not.toContain(promise);
      expect(held?.title).toBe(unheld?.title);
    }
  });

  it('a bot with no worker slots says nothing started and how to allow workers, never that it waits', () => {
    for (const locale of ['en', 'ko', 'pl', 'zh'] as const) {
      setLocale(locale);
      const off = noticeText(card({ notice: { code: 'workers.off', args: { bot: 'B' } } }), i18nT);
      expect(off).toEqual({ title: i18nT('room.notice.workers.off', { bot: 'B' }), body: i18nT('room.notice.workers.off.body') });
      expect(off?.title).toContain('B');
    }
  });

  it('words a known code in Korean, its values worded too; evidence bodies stay as written', () => {
    setLocale('ko');
    expect(noticeText(card({ notice: { code: 'worker.pausedResumable' } }), i18nT)?.title).toBe('워커 일시 중지됨 (이어서 가능)');
    const done = noticeText(card({ notice: { code: 'worker.done', args: { status: 'cancelled' } } }), i18nT);
    expect(done?.body).toContain('작업 취소됨:');
    expect(done?.body).toContain('창은 닫혀요.');
    expect(noticeText(card({ notice: { code: 'gate.noBase', args: { detail: 'origin/main has no npm test script' } } }), i18nT)?.body)
      .toMatch(/^origin\/main has no npm test script\.\n\n지금 상태로는/);
    // The gate's evidence (its command, an error) is not reworded.
    expect(noticeText(card({ body: '`npm test` at abc1234', notice: { code: 'gate.failed', args: { exit: 2 } } }), i18nT))
      .toEqual({ title: '게이트 실패 (종료 코드 2): 작업은 열린 채로 둠', body: '`npm test` at abc1234' });
    expect(ownerCardText(card({ notice: { code: 'research.completed' } }), [], undefined, i18nT).title).toBe('조사 보고됨: 작업 완료');
  });

  it('a My Hermes refusal and an unsettled turn are worded in the reader\'s language; an unknown refusal keeps the English', () => {
    setLocale('ko');
    const refused = card({ title: 'wmux could not confirm this message is yours alone, so it was not sent to My Hermes.', body: undefined, notice: { code: 'wake.refused', args: { refusal: 'notAttended' } } });
    expect(ownerCardText(refused, [], undefined, i18nT).title).toBe('wmux가 이 메시지가 내 것만인지 확인하지 못해서 My Hermes에 보내지 않았어요.');
    expect(noticeText(card({ notice: { code: 'turn.unsettled' } }), i18nT)?.title).toMatch(/^My Hermes가 지난 턴을/);
    expect(noticeText(card({ notice: { code: 'wake.refused', args: { refusal: 'later' } } }), i18nT)).toBeNull();
    expect(noticeText(card({ notice: { code: 'wake.refused' } }), i18nT)).toBeNull();
    // English words it as the card's own title.
    setLocale('en');
    expect(noticeText(refused, i18nT)?.title).toBe(refused.title);
  });

  it('keeps the English for no code, an unknown code or value, and a card that is not the system\'s', () => {
    setLocale('ko');
    expect(noticeText(card({}), i18nT)).toBeNull();
    expect(noticeText(card({ notice: { code: 'worker.someday' } }), i18nT)).toBeNull();
    expect(noticeText(card({ notice: { code: 'worker.done', args: { status: 'exploded' } } }), i18nT)).toBeNull();
    expect(noticeText(card({ actor: bot, notice: { code: 'worker.paused' } }), i18nT)).toBeNull();
    expect(ownerCardText(card({ notice: { code: 'worker.someday' } }), [], undefined, i18nT)).toEqual({ title: 'English title', body: 'English body' });
  });

  it('a budget card says which limit and when the bot picks up again, in the reader\'s language', () => {
    const now = new Date(2026, 9, 16, 1, 38).getTime();
    const until = new Date(2026, 9, 16, 2, 37).getTime();
    const hour = card({ kind: 'budget', notice: { code: 'budget.exhausted', args: { bot: 'Reviewer', limit: 'turns_hour', until } } });
    const en = noticeText(hour, i18nT, now);
    expect(en?.title).toBe('Reviewer is out of turns for this hour');
    expect(en?.body).toContain(`It picks up again at ${formatNoticeTime(until, now)}`);
    expect(en?.title).not.toContain('turns_hour');
    // No time: what lifts it; a worker limit: when a worker ends.
    expect(noticeText(card({ notice: { code: 'budget.exhausted', args: { bot: 'Reviewer', limit: 'turns_day' } } }), i18nT, now)?.body).toMatch(/raise its limit or resume it/);
    expect(noticeText(card({ notice: { code: 'budget.exhausted', args: { bot: 'Reviewer', limit: 'concurrent_workers' } } }), i18nT, now)?.body).toMatch(/one of the running ones ends/);
    setLocale('ko');
    const ko = noticeText(hour, i18nT, now);
    expect(ko?.title).toBe('Reviewer: 이번 시간의 턴을 모두 썼습니다');
    expect(ko?.body).toContain(formatNoticeTime(until, now));
    expect(noticeText(card({ notice: { code: 'budget.held', args: { bot: 'Reviewer', until } } }), i18nT, now)?.title).toBe('대기 중: Reviewer의 턴이 소진됐습니다');
    // A usage-limit park: the title is worded, the body is the provider's own text.
    const limit = noticeText(card({ body: "You've hit your session limit", notice: { code: 'bot.usageLimit', args: { bot: 'Reviewer', until } } }), i18nT, now);
    expect(limit).toEqual({ title: `Reviewer: 사용량 한도에 도달해 ${formatNoticeTime(until, now)}에 다시 시작합니다`, body: "You've hit your session limit" });
    // A limit this build does not know keeps the English.
    expect(noticeText(card({ notice: { code: 'budget.exhausted', args: { bot: 'Reviewer', limit: 'tokens_week' } } }), i18nT, now)).toBeNull();
  });

  it('PR, verdict, hop, verify-gate, error and start-failure cards read in Korean; English matches what main writes', () => {
    const pr = card({ notice: { code: 'pr.merged', args: { pr: 5, title: 'Fix login' } } });
    expect(noticeText(pr, i18nT)?.title).toBe('PR #5 merged: Fix login');
    const verdict = card({ body: 'tests red', notice: { code: 'verdict.recorded', args: { verdict: 'fail', pr: 4, sha: 'abcdef1', bot: 'verifier' } } });
    expect(noticeText(verdict, i18nT)?.title).toBe('Verdict fail for #4 at abcdef1 by verifier');
    const relayed = card({ notice: { code: 'handoff.sent', args: { hop: 'result', to: '대장', title: 'add login', relay: 1 } } });
    expect(noticeText(relayed, i18nT)?.title).toBe('result → 대장: add login (forwarded by wmux)');
    const failed = card({ notice: { code: 'worker.startFailed', args: { title: 'x', cause: 'setup' } } });
    expect(noticeText(failed, i18nT)?.title).toBe('Worker for "x" could not start: its setup failed');
    setLocale('ko');
    expect(noticeText(pr, i18nT)?.title).toBe('PR #5 머지됨: Fix login');
    expect(noticeText(card({ notice: { code: 'pr.closed', args: { pr: 6 } } }), i18nT)?.title).toBe('PR #6 닫힘');
    expect(noticeText(verdict, i18nT)).toEqual({ title: '#4 판정 실패 (abcdef1, verifier)', body: 'tests red' });
    const hop = (h: string) => noticeText(card({ body: '', notice: { code: 'handoff.sent', args: { hop: h, to: '구현', title: 'add login' } } }), i18nT)?.title;
    expect(hop('dispatch')).toBe('구현에게 맡김: add login');
    expect(hop('result')).toBe('구현에게 결과: add login');
    expect(hop('message')).toBe('구현에게 메시지: add login');
    expect(hop('answer')).toBe('구현에게 답함: add login');
    expect(noticeText(relayed, i18nT)?.title).toBe('대장에게 결과: add login (wmux가 전달)');
    expect(noticeText(card({ notice: { code: 'thread.finished', args: { title: 'Ship it' } } }), i18nT)?.title).toBe('완료: Ship it');
    expect(noticeText(card({ notice: { code: 'thread.stopped', args: { title: 'Ship it' } } }), i18nT)?.title).toBe('중지됨: Ship it');
    expect(noticeText(card({ body: '`npm test` at abc1234', notice: { code: 'verify.failed', args: { exit: 1 } } }), i18nT))
      .toEqual({ title: '검증 게이트 실패 (종료 코드 1)', body: '`npm test` at abc1234' });
    expect(noticeText(card({ notice: { code: 'verify.skipped', args: { reason: 'deps_missing' } } }), i18nT)?.title).toBe('검증 게이트 건너뜀 (의존성이 설치되지 않음)');
    expect(noticeText(card({ notice: { code: 'verify.notRunNoWorktree' } }), i18nT)?.body).toBe('작업 워크트리가 디스크에 없어요.');
    expect(noticeText(card({ body: 'boom', notice: { code: 'bot.error', args: { bot: 'Reviewer' } } }), i18nT)).toEqual({ title: 'Reviewer: 오류가 발생했습니다', body: 'boom' });
    expect(noticeText(failed, i18nT)?.title).toBe('"x" 워커를 시작하지 못함: 준비 과정이 실패함');
  });

  it('keeps the English for a hop kind, verdict or start-failure cause this build does not know', () => {
    setLocale('ko');
    expect(noticeText(card({ notice: { code: 'handoff.sent', args: { hop: 'handoff', to: '구현', title: 'x' } } }), i18nT)).toBeNull();
    expect(noticeText(card({ notice: { code: 'handoff.sent', args: { to: '구현', title: 'x' } } }), i18nT)).toBeNull();
    expect(noticeText(card({ notice: { code: 'verdict.recorded', args: { verdict: 'maybe', pr: 4, sha: 'abc', bot: 'v' } } }), i18nT)).toBeNull();
    expect(noticeText(card({ notice: { code: 'worker.startFailed', args: { title: 'x', cause: 'cosmic_rays' } } }), i18nT)).toBeNull();
  });

  it('a slot-wait card words its holders in the reader\'s language; an older card keeps its English holders', () => {
    const args = { title: 'fix login', inUse: 4, cap: 4, holders: 'bot in a turn Dev; workers "a", "b"; 1 other worker starting, resumed or not yet reclaimed', bots: 'Dev', botCount: 1, workers: 'a\nb', workerCount: 2 };
    expect(noticeText(card({ notice: { code: 'worker.waiting', args } }), i18nT)?.body).toContain(': bot in a turn Dev; workers "a", "b"; 1 other worker starting, resumed or not yet reclaimed.');
    setLocale('ko');
    const ko = noticeText(card({ notice: { code: 'worker.waiting', args } }), i18nT)?.body ?? '';
    expect(ko).toContain('턴 진행 중인 봇 Dev; 워커 "a", "b"; 시작 중이거나 재개됐거나 아직 회수되지 않은 다른 워커 1개');
    expect(ko).not.toContain('bot in a turn');
    // More than shown: the rest is counted in the reader's words.
    const more = noticeText(card({ notice: { code: 'worker.waiting', args: { ...args, inUse: 9, workerCount: 8 } } }), i18nT)?.body ?? '';
    expect(more).toContain('워커 "a", "b" 외 6개');
    const old = noticeText(card({ notice: { code: 'worker.waiting', args: { title: 'x', inUse: 1, cap: 1, holders: 'bot in a turn Dev' } } }), i18nT)?.body ?? '';
    expect(old).toContain('bot in a turn Dev');
  });

  it('a skipped gate\'s reason in the reader\'s language; an unknown reason stays as written', () => {
    setLocale('ko');
    expect(noticeText(card({ notice: { code: 'gate.skipped', args: { reason: 'gate_unavailable' } } }), i18nT)?.title).toBe('게이트 건너뜀 (게이트 명령을 시작하지 못함): 작업은 열린 채로 둠');
    expect(noticeText(card({ notice: { code: 'gate.skipped', args: { reason: 'no_gate_command' } } }), i18nT)?.title).not.toContain('no_gate_command');
    expect(noticeText(card({ notice: { code: 'gate.skipped', args: { reason: 'deps_missing' } } }), i18nT)?.title).not.toContain('deps_missing');
    expect(noticeText(card({ notice: { code: 'gate.skipped', args: { reason: 'brand_new' } } }), i18nT)?.title).toBe('게이트 건너뜀 (brand_new): 작업은 열린 채로 둠');
    setLocale('en');
    expect(noticeText(card({ notice: { code: 'gate.skipped', args: { reason: 'gate_unavailable' } } }), i18nT)?.title).toBe('Gate skipped (the gate command could not start): task left open');
    expect(noticeText(card({ notice: { code: 'gate.skipped', args: { reason: 'no_changes' } } }), i18nT)?.title).toBe('Gate skipped (the task made no changes): task left open');
    for (const locale of ['ko', 'pl', 'zh'] as const) {
      setLocale(locale);
      expect(noticeText(card({ notice: { code: 'gate.skipped', args: { reason: 'no_changes' } } }), i18nT)?.title).not.toContain('no_changes');
    }
    setLocale('en');
  });

  it('a no-changes skip names its task in every worded language; a card without the title keeps the plain one', () => {
    setLocale('en');
    expect(noticeText(card({ notice: { code: 'gate.skipped', args: { reason: 'no_changes', title: 'C4 check the API' } } }), i18nT)?.title)
      .toBe('Gate skipped for C4 check the API (the task made no changes): task left open');
    for (const locale of ['ko', 'pl', 'zh'] as const) {
      setLocale(locale);
      const titled = noticeText(card({ notice: { code: 'gate.skipped', args: { reason: 'no_changes', title: 'C4 check the API' } } }), i18nT)?.title ?? '';
      expect(titled).toContain('C4 check the API');
      expect(titled).not.toMatch(/[{}]|no_changes/);
      expect(noticeText(card({ notice: { code: 'gate.skipped', args: { reason: 'no_changes' } } }), i18nT)?.title).not.toContain('{title}');
    }
    setLocale('en');
  });

  it('a task card\'s label in the reader\'s language, a stopped task Cancelled, its evidence body kept', () => {
    setLocale('ko');
    expect(noticeText(card({ notice: { code: 'task.done', args: { title: 'fix login' } } }), i18nT)).toEqual({ title: '작업 완료: fix login', body: 'English body' });
    expect(noticeText(card({ notice: { code: 'task.stoppedByOwner', args: { title: 'fix login' } } }), i18nT)?.title).toBe('작업 취소됨 · 직접 중지함: fix login');
    expect(noticeText(card({ notice: { code: 'task.reported', args: { title: 'fix login' } } }), i18nT)).toEqual({ title: '작업 보고됨 · 검토 대기: fix login', body: 'English body' });
    setLocale('en');
    expect(noticeText(card({ notice: { code: 'task.cancelled', args: { title: 'fix login' } } }), i18nT)?.title).toBe('Task cancelled: fix login');
  });

  it('formatNoticeTime: the time today, the date and time on another day', () => {
    const now = new Date(2026, 9, 16, 1, 0).getTime();
    expect(formatNoticeTime(new Date(2026, 9, 16, 2, 5).getTime(), now)).not.toMatch(/Oct|10/);
    expect(formatNoticeTime(new Date(2026, 9, 17, 2, 5).getTime(), now)).toMatch(/17/);
  });

  it('clock times follow the app\'s language, not the system\'s (round 7)', () => {
    const now = new Date(2026, 9, 16, 1, 0).getTime();
    const at = new Date(2026, 9, 16, 5, 44).getTime();
    const timeLocales = vi.spyOn(Date.prototype, 'toLocaleTimeString');
    const dateLocales = vi.spyOn(Date.prototype, 'toLocaleDateString');
    try {
      setLocale('ko');
      expect(formatNoticeTime(at, now)).toBe(new Date(at).toLocaleTimeString('ko', { hour: '2-digit', minute: '2-digit' }));
      formatNoticeTime(new Date(2026, 9, 17, 2, 5).getTime(), now);
      formatCardTime(at, now);
      formatCardTime(new Date(2026, 9, 17, 2, 5).getTime(), now);
      noticeText(card({ notice: { code: 'budget.held', args: { bot: 'Reviewer', until: at } } }), i18nT, now);
      expect(timeLocales.mock.calls.map((c) => c[0])).not.toContain(undefined);
      expect(dateLocales.mock.calls.map((c) => c[0])).toEqual(['ko', 'ko']);
      expect(new Set(timeLocales.mock.calls.map((c) => c[0]))).toEqual(new Set(['ko']));
      setLocale('en');
      timeLocales.mockClear();
      formatNoticeTime(at, now);
      expect(timeLocales.mock.calls.map((c) => c[0])).toEqual(['en']);
    } finally {
      timeLocales.mockRestore();
      dateLocales.mockRestore();
    }
  });

  it('a research report\'s card says how much of its evidence was verified, in every worded language; one without counts does not', () => {
    for (const loc of ['en', 'ko', 'pl', 'zh'] as const) {
      setLocale(loc);
      const body = noticeText(card({ notice: { code: 'research.completed', args: { verified: 3, total: 3 } } }), i18nT)?.body ?? '';
      expect(body).toMatch(/3\D+3/);
      expect(noticeText(card({ notice: { code: 'research.completed' } }), i18nT)?.body).not.toMatch(/[{}]|\d/);
    }
    setLocale('en');
    expect(noticeText(card({ notice: { code: 'research.completed', args: { verified: 2, total: 3 } } }), i18nT)?.body).toContain('(2 of 3 verified)');
  });

  it('a resumable research worker\'s card speaks of its task folder, not a worktree', () => {
    for (const code of ['worker.doneResumable', 'worker.pausedResumable']) {
      const args: Record<string, string> = code === 'worker.doneResumable' ? { status: 'completed' } : {};
      setLocale('ko');
      expect(noticeText(card({ notice: { code, args: { ...args, kind: 'research' } } }), i18nT)?.body).toContain('작업 폴더와 대화');
      expect(noticeText(card({ notice: { code, args: { ...args, kind: 'research' } } }), i18nT)?.body).not.toContain('워크트리');
      expect(noticeText(card({ notice: { code, args } }), i18nT)?.body).toContain('워크트리와 대화');
      setLocale('en');
      expect(noticeText(card({ notice: { code, args: { ...args, kind: 'research' } } }), i18nT)?.body).toContain('task folder and the conversation are kept');
      for (const loc of ['pl', 'zh'] as const) {
        setLocale(loc);
        const research = noticeText(card({ notice: { code, args: { ...args, kind: 'research' } } }), i18nT)?.body;
        expect(research).toBeTruthy();
        expect(research).not.toBe(noticeText(card({ notice: { code, args } }), i18nT)?.body);
      }
      setLocale('en');
    }
    // A kind this build does not know keeps the card's English.
    expect(noticeText(card({ notice: { code: 'worker.doneResumable', args: { status: 'completed', kind: 'quantum' } } }), i18nT)).toBeNull();
  });

  it('a worker card names its task; one written before it did keeps the title it had', () => {
    const codes = ['worker.paused', 'worker.pausedResumable', 'worker.idlePausedResumable', 'worker.done', 'worker.doneResumable', 'worker.resumed'];
    const base: Record<string, Record<string, string>> = { 'worker.done': { status: 'cancelled' }, 'worker.doneResumable': { status: 'cancelled' }, 'worker.resumed': { by: 'owner', where: 'newPane' } };
    for (const loc of ['en', 'ko', 'pl', 'zh'] as const) {
      setLocale(loc);
      for (const code of codes) {
        const args = base[code] ?? {};
        const named = noticeText(card({ notice: { code, args: { ...args, title: 'Review PR #12' } } }), i18nT)?.title;
        const old = noticeText(card({ notice: { code, args } }), i18nT)?.title;
        expect(named, `${loc} ${code}`).toContain('Review PR #12');
        expect(old, `${loc} ${code}`).toBeTruthy();
        expect(old, `${loc} ${code}`).not.toContain('{title}');
        expect(named, `${loc} ${code}`).toContain(old as string);
      }
    }
    setLocale('en');
    expect(noticeText(card({ notice: { code: 'worker.doneResumable', args: { status: 'cancelled', title: 'Review PR #12' } } }), i18nT)?.title)
      .toBe('Worker done (resumable): Review PR #12');
    setLocale('ko');
    expect(noticeText(card({ notice: { code: 'worker.doneResumable', args: { status: 'cancelled', title: 'Review PR #12' } } }), i18nT)?.title)
      .toBe('워커 종료됨 (이어서 가능): Review PR #12');
    setLocale('en');
    // A title is shown as written, never worded as a template.
    expect(noticeText(card({ notice: { code: 'worker.done', args: { status: 'completed', title: 'Fix {pane} handling' } } }), i18nT)?.title)
      .toBe('Worker done: Fix {pane} handling');
    expect(noticeText(card({ notice: { code: 'worker.resumed', args: { by: 'owner', where: 'folder', title: '{who} {place}' } } }), i18nT)?.title)
      .toBe('Worker resumed: {who} {place}');
  });

  it('says in the reader\'s language what the bot is told of a command that did not run', () => {
    for (const code of ['command.long', 'command.hidden', 'command.key', 'edit.long', 'edit.key']) {
      const said = noticeText(card({ body: 'English for the bot', notice: { code, args: {} } }), i18nT);
      expect(said?.body, code).toBeTruthy();
      expect(said?.body, code).not.toContain('English for the bot');
    }
  });

  it('a folder change says only what there is', () => {
    const title = (puts: number, moves: number) => noticeText(card({ notice: { code: 'folder.change', args: { bot: 'Desk', puts, moves } } }), i18nT)?.title;
    expect([title(1, 2), title(0, 3), title(2, 0)]).toEqual(['Desk, changes in your folders: 1 new, 2 moved', 'Desk, changes in your folders: 3 moved', 'Desk, changes in your folders: 2 new']);
    setLocale('ko');
    expect(title(0, 3)).toBe('Desk, 폴더 변경: 이동 3개');
    setLocale('en');
  });

  it('English words match what main writes', () => {
    expect(noticeText(card({ notice: { code: 'worker.done', args: { status: 'failed' } } }), i18nT)?.body)
      .toBe('Task failed: its Claude stopped because the task ended. Its pane stays open until you have looked at it, then closes. The worktree is kept; no conversation was recorded to resume.');
  });

  it('a card saying a stopped worker can resume offers Resume while its task\'s worker is resumable', () => {
    const paused = card({ notice: { code: 'worker.pausedResumable' }, refs: { taskId: 'wtask-a' } });
    expect(cardResumeTaskId(paused, (id) => id === 'wtask-a')).toBe('wtask-a');
    // Resumed since, or no task named: nothing.
    expect(cardResumeTaskId(paused, () => false)).toBeNull();
    expect(cardResumeTaskId(card({ notice: { code: 'worker.pausedResumable' } }), () => true)).toBeNull();
    expect(cardResumeTaskId(card({ notice: { code: 'worker.paused' }, refs: { taskId: 'wtask-a' } }), () => true)).toBeNull();
    expect(cardResumeTaskId(card({ actor: bot, notice: { code: 'worker.doneResumable' }, refs: { taskId: 'wtask-a' } }), () => true)).toBeNull();
  });
});

describe('cardApplyTaskId', () => {
  const end = (code: string, over: Partial<RoomCard> = {}): RoomCard => ({ version: 1, id: 'c', seq: 1, workspaceId: 'w1', threadId: 'group:grp-0000abcd', kind: 'fact', title: '', actor: system, at: 1, notice: { code }, refs: { taskId: 'wtask-a' }, ...over } as RoomCard);
  it('a task\'s reported or done card offers Apply while its task can be applied', () => {
    expect(cardApplyTaskId(end('task.reported'), (id) => id === 'wtask-a')).toBe('wtask-a');
    expect(cardApplyTaskId(end('task.done'), () => true)).toBe('wtask-a');
    expect(cardApplyTaskId(end('task.reported'), () => false)).toBeNull();
    // A failed task's card, a worker's card or a bot's own card: none.
    expect(cardApplyTaskId(end('task.failed'), () => true)).toBeNull();
    expect(cardApplyTaskId(end('worker.doneResumable'), () => true)).toBeNull();
    expect(cardApplyTaskId(end('task.done', { actor: bot }), () => true)).toBeNull();
  });
});

describe('actorLabel', () => {
  const botActor = { kind: 'bot' as const, workspaceId: 'ws-1', botId: 'bot-0000000d' };
  it('names a bot the runtime no longer lists by the name main keeps, a removed one marked so; never its legacy role', () => {
    expect(actorLabel(botActor, i18nT, [], { 'bot-0000000d': { role: 'lead', name: 'Developer' } })).toBe('Developer');
    expect(actorLabel(botActor, i18nT, [], { 'bot-0000000d': { role: 'lead', name: 'Developer', removed: true } })).toBe('Developer (removed)');
    expect(actorLabel(botActor, i18nT, [], { 'bot-0000000d': { role: 'lead' } })).toBe(i18nT('room.role.lead'));
    expect(actorLabel(botActor, i18nT, [], {})).toBe('Bot');
  });
});

describe('onceText', () => {
  it('a body equal to the title, or starting with it, is the whole text shown once; any other body is kept', () => {
    expect(onceText('Done: merged #12', '  Done: merged #12 ')).toEqual({ title: 'Done: merged #12', body: '' });
    // A turn's long first line: the title is its start, the body the whole text.
    expect(onceText('Checked the build and the  tests', 'Checked the build and the tests pass on main.\n\nNext: docs.'))
      .toEqual({ title: 'Checked the build and the tests pass on main.\n\nNext: docs.', body: '' });
    expect(onceText('Done', 'Merged #12. Done')).toEqual({ title: 'Done', body: 'Merged #12. Done' });
    expect(onceText('Done', '')).toEqual({ title: 'Done', body: '' });
    // A title cut from the body at about 200 characters, mid-word, with or without an ellipsis.
    const long = `${'Rebased the branch onto main and re-ran the suite; '.repeat(4)}everything passes now.`;
    const cut = long.slice(0, 200);
    expect(cut.endsWith(' ')).toBe(false);
    expect(onceText(cut, long)).toEqual({ title: long, body: '' });
    expect(onceText(`${cut}…`, long)).toEqual({ title: long, body: '' });
    expect(onceText(`${cut}...`, long)).toEqual({ title: long, body: '' });
    // An ellipsis alone is not a prefix of everything.
    expect(onceText('…', 'Merged #12')).toEqual({ title: '…', body: 'Merged #12' });
  });
});

describe('kindLabel', () => {
  // Every card kind, checked by the compiler: a new kind must be listed here.
  const ALL: Record<CardKind, true> = {
    fact: true, dispatch: true, status: true, triage: true, verdict: true, report: true, plan: true, proposal: true, opinion: true,
    question: true, human: true, refusal: true, budget: true, approval: true, routine: true, secret_request: true, login_request: true,
    job_changed: true, guest: true, access_request: true, folder_change: true,
  };

  it.each(['en', 'ko', 'pl', 'zh'] as const)('names every card kind in %s, never by its key', (locale) => {
    setLocale(locale);
    try {
      for (const kind of Object.keys(ALL) as CardKind[]) {
        const label = kindLabel(kind, i18nT);
        expect(label, kind).not.toContain('room.kind.');
        expect(label.trim().length, kind).toBeGreaterThan(0);
      }
    } finally {
      setLocale('en');
    }
  });
});

describe('skillCardText', () => {
  const ko = i18nT;
  beforeEach(() => setLocale('ko'));
  afterEach(() => setLocale('en'));
  it('words a skill card\'s title and wmux\'s own lines, and nothing inside its blocks', () => {
    const body = `Ada asks: a short way\n\n${SKILL_CARD_LINES.update}\n\n\`\`\`diff\n${SKILL_CARD_LINES.add}\n+ Ada asks: x\n\`\`\``;
    const card = { kind: 'approval' as const, title: 'Update the skill report 1.1.0?', body, actor: { kind: 'bot', workspaceId: 'w', botId: 'b' } as never };
    const got = ownerCardText(card, [], undefined, ko);
    expect(got.title).toBe(ko('room.approval.skill.updateTitle', { skill: 'report', version: '1.1.0' }));
    expect(got.body).toBe(`${ko('room.approval.skill.asks', { name: 'Ada', reason: 'a short way' })}\n\n${ko('room.approval.skill.update')}\n\n\`\`\`diff\n${SKILL_CARD_LINES.add}\n+ Ada asks: x\n\`\`\``);
    // In English it reads as it is stored, title of an update aside.
    setLocale('en');
    expect(ownerCardText(card, [], undefined, i18nT).body).toBe(body);
    setLocale('ko');
    // A note's card: every sentence of wmux's own, none of the text's or the bot's.
    const own = 'Approve to add this entry; Deny drops it. This bot reads its notes when its session starts.';
    const note = { ...card, title: 'Add this to the bot\'s notes?', body: `Ada asks: x\n\n${SKILL_CARD_LINES.signedIn}\n\n${SKILL_CARD_LINES.yourAsk}\n${own}\n\`\`\`text\n${SKILL_CARD_LINES.yourAsk}\n${own}\n\`\`\`` };
    expect(ownerCardText(note, [], undefined, ko)).toEqual({ title: ko('room.approval.memory.notesAdd'), body: `${ko('room.approval.skill.asks', { name: 'Ada', reason: 'x' })}\n\n${ko('room.approval.skill.signedIn')}\n\n${ko('room.approval.skill.yourAsk')}\n${ko('room.approval.memory.add')} ${ko('room.approval.memory.notes')}\n\`\`\`text\n${SKILL_CARD_LINES.yourAsk}\n${own}\n\`\`\`` });
    expect(ownerCardText({ ...note, body: 'Approve to ask. Nothing else.' }, [], undefined, ko)).toEqual({ title: note.title, body: 'Approve to ask. Nothing else.' });
    setLocale('en');
    expect(ownerCardText({ ...card, title: 'Merge PR #1?' }, [], undefined, i18nT)).toEqual({ title: 'Merge PR #1?', body });
  });
});
