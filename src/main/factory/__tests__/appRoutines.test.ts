// A routine that reads apps (appRoutines.ts) with its store (routines.ts): the
// report goes to the owner alone, a failure is said once, and what may pass by
// itself is tried again. The reader is scripted.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Connector } from '../../../shared/botConnector';
import { APP_ROUTINE_FAILED, isNotStartedCard, type RoutineSchedule } from '../../../shared/botRoutine';
import { isAppReply, isSignInOver } from '../../../shared/connectApp';
import { CONNECTOR_SERVICES } from '../../../shared/connectorServices';
import type { AppReadOutcome, AppReadRequest } from '../../connectors/appReader';
import { isAppAnswer } from '../appAnswerCard';
import { AppRoutines, slotText } from '../appRoutines';
import { RoutineStore, parseRoutineApps, routinesPath } from '../routines';
import type { RoomCardInput } from '../roomWriter';

const ADA = 'bot-0000000a';
const MIN = 60_000;
const DAILY: RoutineSchedule = { kind: 'daily', hour: 7, minute: 0 };
const url = (id: string) => CONNECTOR_SERVICES.find((s) => s.id === id)!.url;
const conn = (id: string): Connector => ({ id: `con-${id}`, name: id, transport: 'http', remote: { url: url(id) }, secrets: [], tools: { mode: 'listed', allowed: ['x'] }, scope: { kind: 'bots', botIds: [ADA] }, offFor: [], enabled: true, createdAt: 1, updatedAt: 1 }) as unknown as Connector;
const ok = (more: Partial<AppReadOutcome> = {}): AppReadOutcome => ({ ok: true, text: 'Standup at ten. SECRET', calls: 1, tools: ['x'], costUsd: 0.02, ...more }) as AppReadOutcome;
const bad = (code: string, app = 'Gmail'): AppReadOutcome => ({ ok: false, code, app, calls: 0, tools: [] }) as AppReadOutcome;

let dir = '';
let clock = 0;
const stores: RoutineStore[] = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-app-routines-')); clock = new Date(2026, 11, 25, 6, 0, 0).getTime(); });
afterEach(async () => {
  await Promise.all(stores.splice(0).map((s) => s.flush().catch(() => undefined)));
  fs.rmSync(dir, { recursive: true, force: true });
});

function rig() {
  const cards: RoomCardInput[] = [];
  const other: unknown[] = [];
  const asked: Array<AppReadRequest & { at?: number }> = [];
  const spent: number[] = [];
  let timers: Array<{ fn: () => void; at: number; id: number }> = [];
  let ids = 0;
  const state = {
    connectors: [conn('google-calendar'), conn('gmail'), conn('notion')], works: true, turns: 5, enabled: true, question: false, reading: false, stopped: 0, up: true, runner: true, engine: 'claude-sdk',
    answer: (() => ok()) as (n: number) => AppReadOutcome | Promise<AppReadOutcome>,
  };
  const bot = { id: ADA, workspaceId: 'ws-1', name: 'Ada', get engine() { return { kind: state.engine }; }, get enabled() { return state.enabled; } };
  const setTimer = (fn: () => void, ms: number) => { timers.push({ fn, at: clock + ms, id: ++ids }); return ids; };
  const clearTimer = (id: unknown) => { timers = timers.filter((t) => t.id !== id); };
  const live: { store: RoutineStore; runner: AppRoutines } = {} as never;
  const boot = () => {
    live.runner = new AppRoutines({
      store: () => live.store,
      writer: () => ({ append: (c: RoomCardInput) => { cards.push(c); return c as never; }, post: (c: RoomCardInput) => { cards.push(c); return { ok: true, card: c } as never; } }),
      reader: () => (!state.up ? null : {
        read: async (req) => { asked.push({ ...req, at: clock }); state.reading = true; try { return await state.answer(asked.length); } finally { state.reading = false; } },
        stop: () => { state.stopped++; }, isReading: (_id, routine) => (routine ? state.reading : state.question),
      }),
      bot: () => bot as never, connectors: () => state.connectors, works: () => state.works,
      turn: (_id, take) => { if (take) state.turns--; return state.turns > 0; }, cost: (_id, usd) => { spent.push(usd); },
      platform: 'darwin', now: () => clock, setTimer, clearTimer,
    });
    live.store = new RoutineStore({
      file: routinesPath(dir), now: () => clock, bots: () => ({ get: () => bot as never }),
      wakes: () => ({ enqueue: (w) => { other.push(w); return {} as never; } }), factLog: () => ({ append: (f) => { other.push(f); return null; } }),
      rooms: () => ({ append: (c) => { cards.push(c); return c as never; } }), factoryEnabled: () => true,
      apps: () => (state.runner ? live.runner : null), appsProblem: (id, apps) => live.runner.problem(id, apps), filesFolder: () => null, setTimer, clearTimer, log: () => undefined,
    });
    stores.push(live.store);
    live.store.load();
    live.store.start();
  };
  boot();
  /** Move on, firing each timer in its turn. */
  const pass = async (ms: number) => {
    const end = clock + ms;
    for (let n = 0; n < 5_000; n++) {
      await new Promise((r) => { setImmediate(r); });
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers = timers.filter((t) => t !== next);
      clock = Math.max(clock, next.at);
      next.fn();
    }
    clock = end;
  };
  const set = (more: Record<string, unknown> = {}) => live.store.set({ botId: ADA, workspaceId: 'ws-1' }, { title: 'Morning report', prompt: 'What is on today, and which mail needs me?', schedule: DAILY, apps: ['google-calendar', 'gmail'], ...more } as never);
  const codes = () => cards.flatMap((c) => (c.notice ? [c.notice.code] : []));
  return { cards, other, asked, spent, state, live, pass, set, codes, boot, dropTimers: () => { timers = []; } };
}
const HOUR = 60 * MIN;

describe('a routine that reads apps', () => {
  it('brings one report to the 1:1, and nothing of it to the bot', async () => {
    const r = rig();
    const made = r.set({ threadId: 'general' });
    expect(made).toMatchObject({ ok: true, routine: { apps: ['google-calendar', 'gmail'], threadId: `dm:${ADA}` } });
    expect(r.cards[0].body).toContain('Reads: Google Calendar, Gmail');
    await r.pass(HOUR + MIN);
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toMatchObject({ botId: ADA, question: 'What is on today, and which mail needs me?', routine: { quiet: false }, apps: [{ connectorId: 'con-google-calendar', name: 'Google Calendar' }, { connectorId: 'con-gmail', name: 'Gmail' }] });
    const card = r.cards.at(-1)!;
    expect(card).toMatchObject({ kind: 'report', threadId: `dm:${ADA}`, actor: { kind: 'system' }, title: 'Morning report · from Google Calendar, Gmail', body: 'Standup at ten. SECRET', notice: { code: 'app.report' }, refs: { appId: 'google-calendar' }, routineRun: { title: 'Morning report' } });
    expect(isAppAnswer(card as never)).toBe(true);
    expect(isAppReply(card as never)).toBe(true);
    // No wake and no fact: not of the report, and not that it ran.
    expect(r.other).toEqual([]);
    await r.live.store.flush();
    expect(fs.readFileSync(routinesPath(dir), 'utf8')).not.toContain('SECRET');
    expect(r.live.store.list(ADA)[0].lastRun).toMatchObject({ ended: 'report' });
    expect([r.spent, r.state.turns]).toEqual([[0.02], 4]);
  });

  it.each([
    [{ apps: ['gmail', 'notion'] }, /one vendor/], [{ apps: ['nope'] }, /ids of apps/], [{ apps: ['google-drive'] }, /do not have Google Drive/],
    [{ apps: ['gmail', 'google-calendar', 'google-drive', 'google-docs'] }, /at most 3/],
    [{ schedule: { kind: 'interval', everyMs: 30 * MIN } }, /once an hour/], [{ prompt: 'My mail and the news on https://news.example/' }, /no web address/], [{ schedule: { kind: 'files', folder: '/v/Bills' } }, /new files start reads no app/],
  ])('is not set as %j', (more, why) => {
    const r = rig();
    const out = r.set(more);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.message).toMatch(why);
  });

  it('keeps its apps in a change that does not name them, and [] takes them away', () => {
    const r = rig();
    const made = r.set();
    const id = made.ok ? made.routine.id : '';
    expect(r.set({ routineId: id, title: 'Later', apps: undefined })).toMatchObject({ ok: true, routine: { title: 'Later', apps: ['google-calendar', 'gmail'] } });
    const plain = r.set({ routineId: id, apps: [] });
    expect(plain.ok && plain.routine.apps).toBeUndefined();
  });

  it('writes nothing for an hourly run with nothing to report, and keeps only the last run', async () => {
    const r = rig();
    r.set({ schedule: { kind: 'interval', everyMs: HOUR } });
    r.state.turns = 50;
    const before = r.cards.length;
    r.state.answer = () => ok({ text: '', nothing: true } as never);
    await r.pass(6 * HOUR + MIN);
    expect(r.asked.map((a) => new Date(a.at!).getHours())).toEqual([7, 8, 9, 10, 11, 12]);
    expect(r.asked).toHaveLength(6);
    expect(r.asked[0].routine).toEqual({ quiet: true });
    expect(r.cards).toHaveLength(before);
    expect(r.other).toEqual([]);
    expect(r.live.store.list(ADA)[0].lastRun).toEqual({ at: expect.any(Number), ended: 'nothing' });
  });

  it('says once that a sign-in is over, and again only after a report came', async () => {
    const r = rig();
    r.set();
    r.state.answer = () => bad('sign_in');
    await r.pass(3 * 24 * HOUR);
    expect(r.asked).toHaveLength(3);
    const failed = r.cards.filter((c) => c.notice?.code === APP_ROUTINE_FAILED);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ kind: 'routine', refs: { appId: 'gmail' }, notice: { args: { why: 'sign_in', app: 'Gmail' } } });
    expect([isSignInOver(failed[0] as never), isNotStartedCard(failed[0] as never)]).toEqual([true, true]);
    r.state.answer = () => ok();
    await r.pass(24 * HOUR);
    r.state.answer = () => bad('sign_in');
    await r.pass(2 * 24 * HOUR);
    expect(r.cards.filter((c) => c.notice?.code === APP_ROUTINE_FAILED)).toHaveLength(2);
  });

  it('answers who pressed Run each time, at once', async () => {
    const r = rig();
    const made = r.set();
    r.state.answer = () => bad('unavailable');
    for (let n = 1; n <= 2; n++) {
      expect(r.live.store.runNow(ADA, made.ok && made.routine.id)).toMatchObject({ ok: true });
      await r.pass(MIN);
      expect(r.cards.filter((c) => c.notice?.code === APP_ROUTINE_FAILED)).toHaveLength(n);
    }
  });

  it('tries again after 5, 15 and 40 minutes when offline, and a late report says for when', async () => {
    const r = rig();
    r.set();
    r.state.answer = (n) => (n < 3 ? bad('unavailable') : ok());
    await r.pass(HOUR + 4 * MIN);
    expect(r.asked).toHaveLength(1);
    await r.pass(2 * MIN);
    expect(r.asked).toHaveLength(2);
    await r.pass(20 * MIN);
    expect(r.asked).toHaveLength(3);
    expect(r.cards.at(-1)).toMatchObject({ title: 'Morning report · for 07:00 · from Google Calendar, Gmail', notice: { code: 'app.reportLate', args: { when: '07:00' } } });
    expect(r.codes()).not.toContain(APP_ROUTINE_FAILED);
    r.state.answer = () => bad('unavailable');
    await r.pass(24 * HOUR + HOUR);
    expect(r.asked).toHaveLength(7);
    expect(r.codes().filter((c) => c === APP_ROUTINE_FAILED)).toHaveLength(1);
  });

  it('a monthly report that comes days late is asked for as of the day it was due, also after a quit', async () => {
    const r = rig();
    r.set({ schedule: { kind: 'monthly', day: 31, hour: 7, minute: 0 } });
    const due = r.live.store.list()[0].nextDueAt!;
    r.state.answer = () => bad('unavailable');
    r.live.store.dispose(); r.live.runner.dispose(); r.dropTimers();
    await r.live.store.flush();
    clock = due + 3 * 24 * HOUR;
    r.boot();
    await r.pass(2 * MIN);
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toMatchObject({ routine: { due } });
    // Ended while it waits to try again: the month's report still comes, once
    // its bot can run.
    await r.live.store.flush();
    r.live.store.dispose(); r.live.runner.dispose(); r.dropTimers();
    r.state.answer = () => ok();
    r.state.enabled = false;
    clock += 2 * 24 * HOUR;
    r.boot();
    await r.pass(3 * MIN);
    expect(r.asked).toHaveLength(1);
    expect(r.cards.filter((c) => c.title.startsWith('Routine missed'))).toHaveLength(0);
    r.state.enabled = true;
    await r.pass(3 * MIN);
    expect(r.cards.at(-1)!.notice?.code).toBe('app.reportLate');
  });

  it('the owner\'s run of a monthly report stands in for the month\'s own only while that has not come', async () => {
    const r = rig();
    r.set({ schedule: { kind: 'monthly', day: 31, hour: 7, minute: 0 } });
    const row = () => r.live.store.list()[0];
    const { id, nextDueAt } = row();
    const due = nextDueAt!;
    const boot = async () => { await r.live.store.flush(); r.live.store.dispose(); r.live.runner.dispose(); r.dropTimers(); r.boot(); };
    const parked = () => { r.live.store.pauseFor(ADA, 'park'); const at = row().nextDueAt; r.live.store.resumeFor(ADA, 'park'); return at; };
    r.state.turns = 50;
    // It waits to try again when the owner presses Run.
    r.state.answer = () => bad('unavailable');
    await r.pass(due - clock + MIN);
    expect(r.live.store.runNow(ADA, id).ok).toBe(true);
    expect(parked()).toBe(due);
    // No report came at all: the same, also after a quit.
    r.state.answer = () => bad('sign_in');
    await r.pass(2 * MIN);
    expect(row().lastRun?.ended).toBe('failed');
    await boot();
    expect(r.live.store.runNow(ADA, id).ok).toBe(true);
    await boot();
    expect(parked()).toBe(due);
    // It came: one the owner starts now is none of the month's.
    r.state.answer = () => ok();
    await r.pass(2 * MIN);
    expect(row().lastRun?.ended).toBe('report');
    const next = row().nextDueAt!;
    expect(next).toBeGreaterThan(due);
    clock += 24 * HOUR;
    expect(r.live.store.runNow(ADA, id).ok).toBe(true);
    expect(parked()).toBe(next);
    // Cut short by a quit and too old to bring: no month was missed.
    expect(r.live.store.runNow(ADA, id).ok).toBe(true);
    await r.live.store.flush();
    r.live.store.dispose(); r.live.runner.dispose(); r.dropTimers();
    clock += 5 * 24 * HOUR;
    const asked = r.asked.length;
    r.boot();
    await r.pass(5 * MIN);
    expect([r.asked.length, r.cards.filter((c) => c.title.startsWith('Routine missed')).length, row().nextDueAt]).toEqual([asked, 0, next]);
  });

  it('a monthly report that is read after midnight is for the month before', async () => {
    const r = rig();
    r.set({ schedule: { kind: 'monthly', day: 31, hour: 23, minute: 59 } });
    const due = r.live.store.list()[0].nextDueAt!;
    clock = due - MIN;
    r.state.question = true;
    await r.pass(MIN);
    r.state.question = false;
    await r.pass(5 * MIN);
    expect(r.asked.at(-1)).toMatchObject({ routine: { due } });
  });

  it('reports the rest when one app is missing, and names that one first', async () => {
    const r = rig();
    r.set();
    r.state.answer = () => ok({ missing: [{ name: 'Gmail', code: 'sign_in' }] } as never);
    await r.pass(HOUR + MIN);
    expect(r.codes()).toEqual(['app.notAnswered', 'app.report']);
    expect(isSignInOver(r.cards.at(-2) as never)).toBe(true);
    expect(r.cards.at(-1)!.title).toBe('Morning report · from Google Calendar');
  });

  it('tells of an hourly one that cannot get through, though each slot comes before the last wait', async () => {
    const r = rig();
    r.set({ schedule: { kind: 'interval', everyMs: HOUR } });
    r.state.answer = () => bad('no_claude');
    await r.pass(12 * HOUR);
    expect(r.codes().filter((c) => c === APP_ROUTINE_FAILED)).toHaveLength(1);
    expect(r.live.store.list(ADA)[0].lastRun?.ended).toBe('failed');
  });

  it('nothing in one app does not hide that the other could not be read', async () => {
    const r = rig();
    r.set({ schedule: { kind: 'interval', everyMs: HOUR } });
    r.state.turns = 50;
    r.state.answer = () => ok({ text: '', nothing: true, missing: [{ name: 'Gmail', code: 'sign_in' }] } as never);
    await r.pass(5 * HOUR);
    expect(r.cards.filter((c) => c.notice?.code === APP_ROUTINE_FAILED).map((c) => c.notice?.args?.app)).toEqual(['Gmail']);
    r.state.answer = () => ok({ text: '', nothing: true } as never);
    await r.pass(HOUR);
    expect(r.live.store.list(ADA)[0].lastRun?.ended).toBe('nothing');
  });

  it('a one-time report that did not come can be asked for again, one that came not', async () => {
    const r = rig();
    const made = r.set({ schedule: { kind: 'once', at: clock + HOUR } });
    const id = made.ok ? made.routine.id : '';
    r.state.answer = () => bad('sign_in');
    await r.pass(HOUR + MIN);
    r.state.answer = () => ok();
    expect(r.live.store.runNow(ADA, id)).toMatchObject({ ok: true });
    await r.pass(MIN);
    expect(r.codes().at(-1)).toBe('app.report');
    expect(r.live.store.runNow(ADA, id).ok).toBe(false);
  });

  it('Run now does not wait for the next try', async () => {
    const r = rig();
    const made = r.set();
    r.state.answer = () => bad('unavailable');
    await r.pass(HOUR + 21 * MIN);
    r.state.answer = () => ok();
    expect(r.live.store.runNow(ADA, made.ok && made.routine.id)).toMatchObject({ ok: true });
    await r.pass(MIN);
    expect(r.codes()).toEqual(['app.report']);
    await r.pass(2 * HOUR);
    expect(r.codes()).toEqual(['app.report']);
  });

  it('an app taken away while its report is on its way: the others bring it', async () => {
    const r = rig();
    const made = r.set({ schedule: { kind: 'once', at: clock + HOUR } });
    r.state.answer = () => bad('unavailable');
    await r.pass(HOUR + 6 * MIN);
    r.state.answer = () => ok();
    r.live.store.dropApp(ADA, made.ok && made.routine.id, 'gmail');
    await r.pass(MIN);
    expect(r.asked.at(-1)?.apps.map((a) => a.name)).toEqual(['Google Calendar']);
    expect(r.codes()).toEqual(['app.report']);
  });

  it('writes nothing in the quiet hours, also when a wait ends in them', async () => {
    const r = rig();
    r.set({ schedule: { kind: 'interval', everyMs: HOUR }, quietHours: { start: '07:10', end: '23:00' } });
    r.state.answer = (n) => (n < 3 ? bad('unavailable') : ok());
    await r.pass(5 * HOUR);
    expect(r.asked).toHaveLength(2);
    expect(r.codes()).toEqual([]);
  });

  it('a turn that comes free later still brings the report', async () => {
    const r = rig();
    r.set();
    r.state.turns = 0;
    await r.pass(HOUR + 2 * MIN);
    r.state.turns = 1;
    await r.pass(5 * MIN);
    expect(r.codes()).toEqual(['app.report']);
  });

  it('is not read by Claude for a bot that was moved to another engine', async () => {
    const r = rig();
    r.set();
    r.state.engine = 'acp';
    await r.pass(HOUR + MIN);
    expect(r.asked).toEqual([]);
    expect(r.codes()).toEqual([APP_ROUTINE_FAILED]);
  });

  it('a one-time report cut short by a quit, days ago, is said to be missed', async () => {
    const r = rig();
    r.set({ schedule: { kind: 'once', at: clock + HOUR } });
    r.state.answer = () => new Promise(() => undefined);
    await r.pass(HOUR + MIN);
    await r.live.store.flush();
    r.live.store.dispose(); r.live.runner.dispose(); r.dropTimers(); r.state.reading = false;
    clock += 3 * 24 * HOUR;
    r.boot();
    await r.pass(MIN);
    expect(r.cards.at(-1)?.title).toBe('Routine missed: Morning report');
    expect(r.live.store.list(ADA)[0].done?.reason).toBe('missed');
  });

  it('reads no app that the bot does not have now, says so, and takes it up again', async () => {
    const r = rig();
    r.set();
    r.state.connectors = [conn('google-calendar')];
    await r.pass(HOUR + MIN);
    expect(r.asked[0].apps).toEqual([expect.objectContaining({ name: 'Google Calendar' })]);
    expect(r.codes()).toEqual(['app.notAnswered', 'app.report']);
    r.state.connectors = [conn('google-calendar'), conn('gmail')];
    await r.pass(24 * HOUR);
    expect(r.asked[1].apps).toHaveLength(2);
    r.state.connectors = [];
    await r.pass(24 * HOUR);
    expect(r.asked).toHaveLength(2);
    expect(r.cards.at(-1)).toMatchObject({ notice: { code: APP_ROUTINE_FAILED, args: { why: 'no_app' } } });
  });

  it('the owner takes one app from it, and not the last', () => {
    const r = rig();
    const made = r.set();
    const id = made.ok ? made.routine.id : '';
    expect(r.live.store.dropApp('bot-0000000b', id, 'gmail').ok).toBe(false);
    expect(r.live.store.dropApp(ADA, id, 'gmail')).toMatchObject({ ok: true, routine: { apps: ['google-calendar'] } });
    expect(r.live.store.dropApp(ADA, id, 'google-calendar').ok).toBe(false);
  });

  it('waits for the owner\'s question, and does not run without a turn left', async () => {
    const r = rig();
    r.set();
    r.state.question = true;
    await r.pass(HOUR + 5 * MIN);
    expect(r.asked).toEqual([]);
    r.state.question = false;
    await r.pass(2 * MIN);
    expect(r.asked).toHaveLength(1);
    r.state.turns = 0;
    await r.pass(24 * HOUR + HOUR);
    expect(r.asked).toHaveLength(1);
    expect(r.cards.at(-1)).toMatchObject({ notice: { args: { why: 'budget' } } });
  });

  it('stops with a pause, a stop, a removed bot; nothing of the run is written then', async () => {
    for (const end of [(s: RoutineStore, id: string) => s.pause({ kind: 'owner' }, id, true), (s: RoutineStore) => s.pauseFor(undefined, 'stop'), (s: RoutineStore) => s.removeBot(ADA)]) {
      clock = new Date(2026, 11, 25, 6, 0, 0).getTime();
      const r = rig();
      const made = r.set();
      let done: (o: AppReadOutcome) => void = () => undefined;
      r.state.answer = () => new Promise((res) => { done = res; });
      await r.pass(HOUR + MIN);
      expect(r.asked).toHaveLength(1);
      end(r.live.store, made.ok ? made.routine.id : '');
      expect(r.state.stopped).toBe(1);
      done(ok());
      await r.pass(MIN);
      expect(r.codes()).toEqual([]);
      r.live.store.removeBot(ADA);
      await r.live.store.flush();
    }
  });

  it('a quit in the middle: the report comes at the next start, once, and says for when', async () => {
    const r = rig();
    r.set();
    r.state.answer = () => new Promise(() => undefined);
    await r.pass(HOUR + MIN);
    await r.live.store.flush();
    r.live.store.dispose(); r.live.runner.dispose(); r.dropTimers(); r.state.reading = false;
    clock += 2 * HOUR;
    r.state.answer = () => ok();
    r.boot();
    await r.pass(MIN);
    expect(r.asked).toHaveLength(2);
    expect(r.cards.at(-1)!.title).toContain('for 07:00');
    await r.live.store.flush();
    r.live.store.dispose(); r.live.runner.dispose(); r.dropTimers();
    r.boot();
    await r.pass(MIN);
    expect(r.asked).toHaveLength(2);
  });

  it('loses nothing when what reads the apps comes up after the routines', async () => {
    for (const cut of [true, false]) {
      clock = new Date(2026, 11, 25, 6, 0, 0).getTime();
      const r = rig();
      r.set();
      if (cut) {
        r.state.answer = () => new Promise(() => undefined);
        await r.pass(HOUR + MIN);
      }
      await r.live.store.flush();
      r.live.store.dispose(); r.live.runner.dispose(); r.dropTimers(); r.state.reading = false;
      const before = r.asked.length;
      clock = new Date(2026, 11, 25, 9, 0, 0).getTime();
      r.state.answer = () => ok();
      r.state.runner = false;
      r.state.up = false;
      r.boot();
      await r.pass(5 * MIN);
      r.state.runner = true;
      await r.pass(5 * MIN);
      expect(r.asked).toHaveLength(before);
      r.state.up = true;
      await r.pass(5 * MIN);
      expect(r.asked).toHaveLength(before + 1);
      expect(r.cards.at(-1)!.title).toContain('for 07:00');
      expect(r.codes()).not.toContain(APP_ROUTINE_FAILED);
      r.live.store.removeBot(ADA);
      await r.live.store.flush();
      r.live.store.dispose(); r.live.runner.dispose();
    }
  });

  it('a slot that passed while wmux was closed runs once', async () => {
    const r = rig();
    r.set();
    await r.live.store.flush();
    r.live.store.dispose(); r.live.runner.dispose(); r.dropTimers();
    clock += 3 * 24 * HOUR + 3 * HOUR;
    r.boot();
    await r.pass(HOUR);
    expect(r.asked).toHaveLength(1);
    expect(r.cards.at(-1)!.title).toContain('for 07:00');
  });

  it('a file changed by hand reads no two vendors, and wakes no bot instead', async () => {
    const r = rig();
    r.set();
    await r.live.store.flush();
    r.live.store.dispose(); r.live.runner.dispose(); r.dropTimers();
    const file = routinesPath(dir);
    const text = fs.readFileSync(file, 'utf8');
    for (const apps of [['gmail', 'notion'], [7], 'gmail']) {
      const raw = JSON.parse(text);
      raw.routines[0].apps = apps;
      raw.routines[0].nextDueAt = clock + MIN;
      delete raw.routines[0].trouble;
      fs.writeFileSync(file, JSON.stringify(raw));
      r.boot();
      await r.pass(5 * MIN);
      expect(r.cards.at(-1)).toMatchObject({ notice: { code: APP_ROUTINE_FAILED, args: { why: 'no_app' } } });
      await r.live.store.flush();
      r.live.store.dispose(); r.live.runner.dispose(); r.dropTimers();
    }
    expect([r.asked, r.other]).toEqual([[], []]);
  });

  it('names a time of another day with its date', () => {
    const at = new Date(2026, 11, 24, 7, 5).getTime();
    expect([slotText(at, at + HOUR), slotText(at, at + 24 * HOUR)]).toEqual(['07:05', '12-24 07:05']);
    expect(parseRoutineApps(['gmail', 'gmail'])).toEqual(['gmail']);
  });
});
