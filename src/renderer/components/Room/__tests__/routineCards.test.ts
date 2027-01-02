// The window reads a routine's card back from the English main writes
// (roomFormat.ts routineCardText). Here main itself writes every one of them,
// so a word changed there fails here instead of leaving the owner English.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BotProfile } from '../../../../shared/bot';
import type { RoutineSchedule } from '../../../../shared/botRoutine';
import { CONNECTOR_SERVICES } from '../../../../shared/connectorServices';
import { AppRoutines } from '../../../../main/factory/appRoutines';
import type { RoomCardInput } from '../../../../main/factory/roomWriter';
import { FILES_STOPS, RoutineStore, routinesPath } from '../../../../main/factory/routines';
import type { WakeItem } from '../../../../shared/wake';
import { loadLocale, setLocale, t } from '../../../i18n';
import { routineCardText } from '../roomFormat';

const BOT = 'bot-0000000a';
const TITLE = 'zz-check';
const HOUR = 3_600_000;
let dir = '';
let clock = 0;
let closed: 'left' | 'deleted' | 'unreadable' | 'other' | null = null;
let cards: RoomCardInput[] = [];
let store: RoutineStore;

beforeAll(() => loadLocale('ko'));
beforeEach(() => {
  setLocale('ko');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-routine-cards-'));
  clock = new Date(2026, 11, 25, 8, 0, 0).getTime();
  cards = [];
  closed = null;
  let n = 0;
  store = new RoutineStore({
    file: routinesPath(dir), now: () => clock, newId: () => `r-test${String(n += 1).padStart(6, '0')}`,
    bots: () => ({ get: () => ({ id: BOT, enabled: true }) as unknown as BotProfile }),
    wakes: () => ({ enqueue: () => ({ id: 'w-1' }) as never }), factLog: () => null,
    rooms: () => ({ append: (c) => { cards.push(c); return null; }, post: (c) => { cards.push(c); return { ok: true } as never; } }),
    closedThread: () => closed, factoryEnabled: () => true, filesFolder: () => null, appsProblem: () => null,
    setTimer: () => 0, clearTimer: () => undefined, log: () => undefined,
  });
  store.load();
});
afterEach(async () => {
  setLocale('en');
  await store.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

const set = (schedule: RoutineSchedule, extra: Record<string, unknown> = {}): string => {
  const r = store.set({ botId: BOT, workspaceId: 'ws-1' }, { title: TITLE, prompt: 'English words of the bot', schedule, ...extra });
  if (!r.ok) throw new Error(r.message);
  return r.routine.id;
};

/** Every line in Korean, the routine's own title as written. */
function inKorean(card: RoomCardInput): void {
  const said = routineCardText(card, t);
  expect(said, card.title).not.toBeNull();
  expect(said!.title).toContain(TITLE);
  for (const line of [said!.title, ...said!.body.split('\n').filter(Boolean)]) {
    expect(line, `${card.title}\n${card.body}`).toMatch(/[가-힣]/);
    expect(line).not.toMatch(/room\.|schedules\./);
  }
}

describe('a routine card main writes', () => {
  it.each<[string, RoutineSchedule, Record<string, unknown>]>([
    ['minutes, with quiet hours', { kind: 'interval', everyMs: HOUR / 2 }, { quietHours: { start: '22:00', end: '07:00' } }],
    ['hours, of apps', { kind: 'interval', everyMs: 2 * HOUR }, { apps: ['gmail', 'google-calendar'] }],
    ['daily', { kind: 'daily', hour: 7, minute: 0 }, {}],
    ['some days', { kind: 'daily', hour: 7, minute: 5, weekdays: [1, 3] }, {}],
    ['a day of the month', { kind: 'monthly', day: 1, hour: 9, minute: 0 }, {}],
    ['a day not every month has', { kind: 'monthly', day: 30, hour: 9, minute: 0 }, {}],
    ['the last day of the month', { kind: 'monthly', day: 31, hour: 9, minute: 0 }, {}],
    ['once', { kind: 'once', at: new Date(2026, 11, 27, 9, 0).getTime() }, {}],
    ['new files', { kind: 'files', folder: path.resolve('/v/Bills') }, { quietHours: { start: '22:00', end: '07:00' } }],
    ['new files of a kind', { kind: 'files', folder: path.resolve('/v/Bills'), endings: ['pdf', 'jpg'] }, {}],
  ])('has its schedule in the owner\'s language: %s', (_what, schedule, extra) => {
    set(schedule, extra);
    expect(cards).toHaveLength(1);
    inKorean(cards[0]);
  });

  it('is known by all it can say of a routine', async () => {
    const id = set({ kind: 'daily', hour: 9, minute: 0 });
    set({ kind: 'daily', hour: 10, minute: 0 }, { routineId: id });
    store.pause({ kind: 'owner' }, id, true);
    store.pause({ kind: 'owner' }, id, false);
    const dropped = (code: 'queue_full' | 'expired', attempts: number): void => store.couldNotStart({
      id: 'w', botId: BOT, workspaceId: 'ws-1', reason: { kind: 'routine', routineId: id, dueAt: clock }, priority: 2, enqueuedAt: 1, attempts, state: 'dropped', dropped: { code },
    } as WakeItem);
    dropped('queue_full', 0);
    dropped('expired', 0);
    dropped('expired', 1);
    store.pauseFor(BOT, 'stop');
    store.remove(BOT, id);
    // One set in a group chat its bot may no longer post in.
    for (const why of ['left', 'deleted', 'unreadable', 'other'] as const) {
      closed = why;
      store.runNow(BOT, set({ kind: 'interval', everyMs: HOUR }, { threadId: 'group:grp-0000aaaa' }));
    }
    closed = null;
    const once = set({ kind: 'once', at: clock + HOUR });
    store.pause({ kind: 'owner' }, once, true);
    clock += 2 * HOUR;
    store.pause({ kind: 'owner' }, once, false);
    for (const why of Object.keys(FILES_STOPS) as Array<keyof typeof FILES_STOPS>) store.pauseFiles(set({ kind: 'files', folder: path.resolve('/v/Bills') }), why);

    set({ kind: 'monthly', day: 1, hour: 9, minute: 0 });
    // Years on, so that no day here is called today.
    clock = new Date(2031, 2, 20, 9, 0).getTime();
    store.tick();
    expect(routineCardText(cards.at(-1)!, t)?.body).toMatch(/3월 1일/);

    const mail = set({ kind: 'daily', hour: 7, minute: 0 }, { apps: ['gmail'] });
    const gmail = CONNECTOR_SERVICES.find((s) => s.id === 'gmail')!;
    const reports = new AppRoutines({
      store: () => store, writer: () => ({ append: (c: RoomCardInput) => { cards.push(c); return null; } }) as never,
      bot: () => ({ id: BOT, enabled: true, engine: { kind: 'claude-sdk' } }) as never, works: () => false, turn: () => true, cost: () => undefined, platform: 'darwin',
      connectors: () => [{ id: 'con-1', transport: 'http', secrets: [], remote: { url: gmail.url, headers: {} }, tools: { mode: 'listed', allowed: ['search'] } } as never],
      reader: () => ({ isReading: () => false, stop: () => undefined, read: async () => ({ ok: false, code: 'sign_in', calls: 0, tools: [] }) }) as never,
      now: () => clock, setTimer: (fn) => { fn(); return 0; }, clearTimer: () => undefined,
    });
    reports.run(store.get(mail)!, clock, true);
    await new Promise((done) => setTimeout(done, 0));
    reports.dispose();

    for (const c of cards) {
      // Its own notice words the body of this one (noticeText).
      if (c.title.startsWith('No report: ')) expect(routineCardText(c, t)?.title).toMatch(/[가-힣]/);
      else inKorean(c);
    }
    expect(cards.filter((c) => c.title.startsWith('Routine reports here now')).map((c) => routineCardText(c, t)!.title)).toEqual([expect.stringContaining('더 이상 없습니다'), expect.stringContaining('삭제되었습니다'), expect.stringContaining('읽을 수 없어'), expect.stringContaining('쓸 수 없습니다')]);
    // Each kind of card was made here, the one of a routine without a report too.
    expect([...new Set(cards.map((c) => c.title.split(': ')[0]))].sort()).toEqual([
      "Couldn't run again", "Couldn't start", 'No report', 'Routine changed', 'Routine created', 'Routine deleted', 'Routine missed', 'Routine paused', 'Routine paused (stopped)', 'Routine reports here again', 'Routine reports here now', 'Routine resumed',
    ]);
  });

  it('has no kind this test does not make', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../../main/factory/routines.ts'), 'utf8');
    const verbs = [...src.matchAll(/this\.card\((?:[^()']|'[^']*'(?! *[,)] *$))*?, '([^']+)'(?:, \{[^}]*\})?\);/gm)].map((m) => m[1]);
    expect(verbs.length).toBe((src.match(/this\.card\(/g) ?? []).length);
    for (const verb of new Set(verbs)) expect(routineCardText({ kind: 'routine', title: `${verb}: x`, body: '' }, t), verb).not.toBeNull();
  });
});
