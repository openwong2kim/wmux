// wmux's notices as a chat shows them: one plain sentence that keeps what the
// owner needs, in every locale that words the Bots page.
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PAGE_FIRSTS, PAGE_STUCK, PAGE_TROUBLES, PAGE_UNTOLD } from '../../../../shared/botRoutine';
import type { RoomCard } from '../../../../shared/room';
import { en } from '../../../i18n/locales/en';
import { loadLocale, setLocale, t } from '../../../i18n';
import { noticeLine } from '../roomFormat';

beforeAll(() => Promise.all((['ko', 'pl', 'zh'] as const).map(loadLocale)));
afterEach(() => setLocale('en'));

type Args = Record<string, string | number>;
const at = new Date(2026, 11, 31, 15, 0).getTime();
const card = (code: string, args?: Args, actor: RoomCard['actor'] = { kind: 'system' }) => ({ actor, notice: { code, ...(args ? { args } : {}) } });
const line = (code: string, args?: Args) => noticeLine(card(code, args), t, at);

const CASES: [string, Args][] = [
  ['conversation.refused', { bot: 'Dev' }],
  ['worker.stopUnconfirmed', { title: 'Quote' }], ['worker.waiting', { title: 'Quote' }],
  ['task.apart', { title: 'Quote' }], ['task.apartEmpty', { title: 'Quote' }], ['task.apartWaiting', { title: 'Quote' }], ['task.apartUnknown', {}],
  ['task.inputRequired', { title: 'Quote', why: 'trustDialog' }], ['task.inputRequired', { title: 'Quote', why: 'launchFailed' }],
  ['wake.apart', { bot: 'Dev' }], ['routine.workersDropped', { bot: 'Dev' }],
  ['budget.exhausted', { bot: 'Dev', limit: 'turns_day', until: at }], ['budget.exhausted', { bot: 'Dev', limit: 'worker_hours_day', until: at }],
  ['budget.held', { bot: 'Dev', until: at }], ['budget.held', { bot: 'Dev' }],
  ['app.declinedKept', { app: 'Gmail' }], ['turn.unsettled', {}],
  ...PAGE_FIRSTS.map((what): [string, Args] => ['page.first', { routine: 'Notices', what, count: 42, word: 'Sold out', cut: 0 }]),
  ['page.unreadable', { routine: 'Notices', why: 'sign_in' }],
  ['page.busy', { routine: 'Notices' }], ['page.busyAll', { bot: 'Dev' }], ['page.anew', { routine: 'Notices' }], ['page.nothing', { routine: 'Notices' }], ['page.added', { routine: 'Notices', line: 'x'.repeat(80) }], ...PAGE_STUCK.map((why): [string, Args] => ['page.stuck', { routine: 'Notices', why }]), ...PAGE_UNTOLD.map((why): [string, Args] => ['page.untold', { routine: 'Notices', why }]),
  ...['routineBotWritten', 'routineOutsideDm', 'routineCleanUnknown', 'routineTainted', 'roomDirtyPaused', 'notOwnerMessage', 'outsideDm', 'notAttended', 'roomUnreadable', 'roomDirty']
    .map((refusal): [string, Args] => ['wake.refused', { refusal }]),
];

describe('noticeLine', () => {
  it('covers every line the locales word', () => {
    const shown = new Set(CASES.map(([code, args]) => line(code, args)));
    expect(shown.size).toBe(Object.keys(en).filter((k) => k.startsWith('botsPage.notice.')).length);
  });

  it('keeps when it goes on, and what to do', () => {
    expect(line('page.unreadable', { routine: 'Notices', why: 'sign_in' })).toBe('“Notices” can\'t read its page: it asks for a sign-in, and wmux opens it without one.');
    expect(line('budget.exhausted', { bot: 'Dev', limit: 'turns_hour', until: at })).toMatch(/^Dev is out of turns until .*3:00/);
    expect(line('budget.held', { bot: 'Dev', until: at })).toMatch(/3:00/);
    expect(line('conversation.refused', { bot: 'Dev' })).toContain('a new conversation gets your message again');
  });

  for (const locale of ['en', 'ko', 'pl', 'zh'] as const) {
    it(`${locale}: each is worded, short and whole`, () => {
      setLocale(locale);
      for (const [code, args] of CASES) {
        const said = line(code, args);
        expect(said, code).toBeTruthy();
        expect(said, code).not.toMatch(/[{}]|botsPage\./);
        expect(said!.length, `${code}: ${said}`).toBeLessThanOrEqual(105);
      }
      // Why a page cannot be read is in the line, each in one sentence.
      const whys = PAGE_TROUBLES.map((why) => line('page.unreadable', { routine: 'Notices', why })!);
      expect(new Set(whys).size).toBe(PAGE_TROUBLES.length);
      for (const said of whys) {
        expect(said).not.toMatch(/[{}]|room\.|botsPage\.|[.。].*[.。]/);
        expect(said.length, said).toBeLessThanOrEqual(105);
      }
    });
  }

  it('leaves a notice its own title: no line for its code, no subject named, or not one of wmux\'s', () => {
    expect(line('gate.passed')).toBeNull();
    expect(line('budget.exhausted', { bot: 'Dev', limit: 'concurrent_workers' })).toBeNull();
    expect(line('worker.stopUnconfirmed')).toBeNull();
    expect(line('wake.refused', { refusal: 'somethingNew' })).toBeNull();
    expect(line('page.unreadable', { routine: 'Notices', why: 'somethingNew' })).toBeNull();
    expect(line('page.first', { routine: 'Notices', what: 'somethingNew' })).toBeNull();
    expect(noticeLine(card('conversation.refused', { bot: 'Dev' }, { kind: 'human' }), t, at)).toBeNull();
    expect(noticeLine({ actor: { kind: 'system' } }, t, at)).toBeNull();
  });
});
