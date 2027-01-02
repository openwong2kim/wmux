// A bot's own routines: validation, the per-bot cap, firing once per slot
// (a run of missed slots fires once), skipping bots that cannot run, the
// pause reasons and what lifts them, cards, and persistence; one-time
// routines and their grace window; quiet hours.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BotEventPayload, BotProfile } from '../../../shared/bot';
import type { FactDraft } from '../../../shared/facts';
import { ROUTINE_LIMITS, type RoutineSchedule } from '../../../shared/botRoutine';
import type { WakeEnqueueInput } from '../wakeQueue';
import type { RoomCardInput } from '../roomWriter';
import { onBotLifecycle } from '../../pipe/handlers/routine.rpc';
import { MONTHLY_GRACE_MS, ONCE_GRACE_MS, RoutineStore, inQuietHours, latestSlot, nearestMonthly, nextSlot, parseQuietHours, parseSchedule, routinesMorePath, routinesPath, scheduleLabel } from '../routines';
import { restoreTimeZone } from '../../../test-utils/timeZone';

const MIN = 60_000;
const HOUR = 60 * MIN;
const A = 'bot-0000000a';
const B = 'bot-0000000b';

let dir = '';
let clock = 0;
const stores: RoutineStore[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-w2-routines-'));
  clock = new Date(2026, 9, 13, 8, 0, 0).getTime();
});
afterEach(async () => {
  // Let every write land before the folder goes.
  await Promise.all(stores.splice(0).map((s) => s.flush().catch(() => undefined)));
  fs.rmSync(dir, { recursive: true, force: true });
});

function profile(id: string, extra: Partial<BotProfile> = {}): BotProfile {
  return {
    version: 1, id, workspaceId: 'ws-1', role: 'lead', name: id, engine: { kind: 'claude-sdk' }, triggers: [],
    budget: { maxTurnsPerDay: 10, maxConcurrentWorkers: 1, maxWorkerHoursPerDay: 1, turnTimeoutMs: 60_000 },
    enabled: true, createdAt: 1, updatedAt: 1, ...extra,
  };
}

function track(s: RoutineStore): RoutineStore {
  stores.push(s);
  return s;
}

function rig(over: { files?: boolean; foldersOf?: () => string[] | null; bots?: BotProfile[]; enabled?: boolean; replyTo?: (botId: string, workspaceId: string, threadId: string) => string | undefined; closedThread?: (bot: { id: string }, thread: string) => 'left' | 'deleted' | 'unreadable' | 'other' | null } = {}) {
  const bots = over.bots ?? [profile(A), profile(B)];
  const facts: FactDraft[] = [];
  const wakes: WakeEnqueueInput[] = [];
  const queued: Array<{ id: string; botId: string; reason: WakeEnqueueInput['reason']; state: string }> = [];
  const cards: RoomCardInput[] = [];
  const events: BotEventPayload[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  let n = 0;
  const state = { enabled: over.enabled ?? true, missed: 0, full: false };
  const keys = new Set<string>();
  const make = () => track(new RoutineStore({
    file: routinesPath(dir),
    now: () => clock,
    bots: () => ({ get: (id: string) => bots.find((b) => b.id === id) ?? null }),
    wakes: () => ({
      enqueue: (i) => { wakes.push(i); queued.push({ id: `w-${wakes.length}`, botId: i.botId, reason: i.reason, state: 'queued' }); return { id: `w-${wakes.length}` } as never; },
      list: (f: { botId?: string; states?: readonly string[] } = {}) => queued.filter((w) => (!f.botId || w.botId === f.botId) && (!f.states || f.states.includes(w.state))) as never,
      drop: (id: string) => { const w = queued.find((x) => x.id === id); if (w) w.state = 'dropped'; return (w ?? null) as never; },
    }),
    factLog: () => ({ append: (d) => { facts.push(d); return null; } }),
    rooms: () => ({
      append: (c, extra) => { cards.push(extra?.replyTo ? { ...c, replyTo: extra.replyTo } as RoomCardInput : c); return null; },
      post: (c) => {
        if (state.full) throw new Error('disk full');
        const key = c.clientPostId as string;
        if (keys.has(key)) return { ok: true, duplicate: true } as never;
        keys.add(key);
        cards.push(c);
        return { ok: true } as never;
      },
      find: (_ws, match) => (cards.toReversed().find((c) => match(c as never)) ?? null) as never,
    }),
    ...(over.replyTo ? { replyTo: over.replyTo } : {}),
    ...(over.closedThread ? { closedThread: over.closedThread } : {}),
    ...(over.foldersOf ? { foldersOf: over.foldersOf } : {}),
    factoryEnabled: () => state.enabled,
    ...(over.files ? {
      filesFolder: (botId: string, folder: string) => (botId === A && folder === path.resolve('/d/in') ? null : 'not connected'),
      watch: { changed: () => undefined, counts: () => ({ waiting: 0, missed: state.missed }), startMissed: () => { const n = state.missed; state.missed = 0; return n; } },
    } : {}),
    emit: (e) => events.push(e),
    newId: () => `r-test${String(n += 1).padStart(6, '0')}`,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => undefined,
    log: () => undefined,
  }));
  const store = make();
  store.load();
  return { store, make, bots, facts, wakes, queued, cards, events, timers, state };
}

const hourly: RoutineSchedule = { kind: 'interval', everyMs: HOUR };
const set = (r: ReturnType<typeof rig>, botId = A, extra: Record<string, unknown> = {}) =>
  r.store.set({ botId, workspaceId: 'ws-1' }, { title: 'Check PRs', prompt: 'Read the open PRs and say what needs me.', schedule: hourly, ...extra });

describe('routine cards answer the owner message', () => {
  it('a bot\'s routine card replies to the owner message its wake is about; the owner\'s does not', () => {
    const asked: string[] = [];
    const r = rig({ replyTo: (botId, ws, thread) => { asked.push(`${botId} ${ws} ${thread}`); return 'c-owner'; } });
    const made = set(r);
    if (!made.ok) throw new Error('set failed');
    expect(r.cards[0]).toMatchObject({ kind: 'routine', actor: { kind: 'bot', botId: A }, replyTo: 'c-owner' });
    expect(asked).toEqual([`${A} ws-1 general`]);
    r.store.pause({ kind: 'owner' }, made.routine.id, true);
    expect(r.cards[1]).toMatchObject({ kind: 'routine', actor: { kind: 'human' } });
    expect(r.cards[1]).not.toHaveProperty('replyTo');
    expect(asked).toHaveLength(1);
  });
});

describe('a routine\'s cards', () => {
  it('have its prompt only where it is set or changed, and say which folders its words come from', () => {
    const r = rig({ foldersOf: () => ['/docs/Bills'] });
    const made = set(r);
    if (!made.ok) throw new Error('set failed');
    set(r, A, { routineId: made.routine.id, title: 'Check bills' });
    r.store.pause({ kind: 'owner' }, made.routine.id, true);
    r.store.pause({ kind: 'owner' }, made.routine.id, false);
    r.store.pauseFor(A, 'stop');
    r.store.remove(A, made.routine.id);
    const prompt = 'Read the open PRs and say what needs me.';
    expect(r.cards.map((c) => [c.title.split(':')[0], c.body?.includes(prompt)])).toEqual([
      ['Routine created', true], ['Routine changed', true], ['Routine paused', false], ['Routine resumed', false], ['Routine paused (stopped)', false], ['Routine deleted', false],
    ]);
    for (const c of r.cards) expect(c.marks).toEqual({ botId: A, conversation: `routine:${made.routine.id}`, connectedRead: ['/docs/Bills'] });
    const clean = rig();
    set(clean);
    expect(clean.cards[0].marks).toBeUndefined();
    // One that new files start: its cards too, and the one that says why it stopped.
    const byFiles = rig({ files: true, foldersOf: () => ['/docs/Bills'] });
    const one = set(byFiles, A, { schedule: { kind: 'files', folder: path.resolve('/d/in') } });
    if (!one.ok) throw new Error('set failed');
    byFiles.store.pauseFiles(one.routine.id, 'many');
    expect(byFiles.cards.map((c) => [c.body?.includes(prompt), c.body?.includes('more names'), c.marks?.connectedRead])).toEqual([[true, false, ['/docs/Bills']], [false, true, ['/docs/Bills']]]);
  });
});

describe('a routine started by new files', () => {
  const files: RoutineSchedule = { kind: 'files', folder: path.resolve('/d/in'), endings: ['pdf'] };
  const store_ = (r: ReturnType<typeof rig>) => {
    fs.mkdirSync(path.dirname(routinesPath(dir)), { recursive: true });
    fs.writeFileSync(routinesPath(dir), JSON.stringify({ version: 1, routines: [{ id: 'r-files0001', botId: A, workspaceId: 'ws-1', title: 'Sort', prompt: 'Sort them.', schedule: files, state: 'active', createdAt: 1, updatedAt: 1, nextDueAt: 5 }] }));
    r.store.load();
    return () => r.store.get('r-files0001');
  };

  it('is made by the bot, a card or the owner for a folder connected to that bot, and runs in its 1:1; run now hands over what was missed', () => {
    const r = rig({ files: true });
    const fields = { title: 't', prompt: 'p', schedule: files };
    expect(set(r, A, { schedule: files })).toMatchObject({ ok: true, routine: { schedule: files, state: 'active' } });
    expect(r.store.check({ botId: A }, fields)).toMatchObject({ ok: true });
    const mine = r.store.ownerSet({ botId: A, workspaceId: 'ws-1' }, { botId: A, ...fields });
    if (!mine.ok) throw new Error(mine.message);
    expect(mine.routine).toMatchObject({ author: 'owner', threadId: `dm:${A}` });
    expect(r.cards.at(-1)).toMatchObject({ threadId: `dm:${A}`, body: expect.stringContaining('changes nothing there without your approval') });
    for (const res of [set(r, B, { schedule: files }), r.store.ownerSet({ botId: B, workspaceId: 'ws-1' }, { botId: B, ...fields }), r.store.check({ botId: A }, { ...fields, schedule: { ...files, folder: path.resolve('/d') } })]) {
      expect(res).toMatchObject({ ok: false, message: 'not connected' });
    }
    expect(r.store.runNow(A, mine.routine.id)).toMatchObject({ ok: false, message: expect.stringContaining('no file waits') });
    r.state.missed = 3;
    expect(r.store.runNow(A, mine.routine.id)).toMatchObject({ ok: true, routine: { files: { missed: 0 } } });
    expect(r.wakes).toEqual([]);
    r.store.pause({ kind: 'owner' }, mine.routine.id, true);
    r.state.missed = 3;
    expect(r.store.runNow(A, mine.routine.id)).toMatchObject({ ok: false, message: expect.stringContaining('paused') });
    r.events.length = 0;
    r.store.filesCounted(A);
    expect(r.events).toEqual([{ type: 'routines-changed', botId: A }]);
  });

  it('is read from the file, and not made where no folder can be asked for', () => {
    const r = rig();
    expect(parseSchedule({ ...files, endings: ['PDF', 'pdf'] })).toEqual(files);
    expect(parseSchedule({ kind: 'files', folder: 'in' })).toMatch(/whole path/);
    expect(parseSchedule({ ...files, endings: ['../x'] })).toMatch(/endings/);
    for (const res of [set(r, A, { schedule: files }), r.store.ownerSet({ botId: A, workspaceId: 'ws-1' }, { botId: A, title: 't', prompt: 'p', schedule: files }), r.store.check({ botId: A }, { title: 't', prompt: 'p', schedule: files })]) {
      expect(res).toMatchObject({ ok: false, message: 'schedule.kind must be interval, daily or once' });
    }
    expect(store_(r)()).toMatchObject({ schedule: files, state: 'active' });
  });

  it('has no slot, is fired by its files alone, and is paused with why until the owner resumes it', async () => {
    const r = rig();
    const get = store_(r);
    expect(get()).not.toHaveProperty('nextDueAt');
    clock += 40 * 24 * HOUR;
    expect(r.store.tick()).toEqual([]);
    expect(r.store.runNow(A, 'r-files0001')).toMatchObject({ ok: false });
    expect(r.store.fireFiles('r-files0001', clock)).toBe(true);
    expect(r.wakes).toMatchObject([{ reason: { kind: 'routine', routineId: 'r-files0001', dueAt: clock, files: true }, priority: 2, threadId: `dm:${A}` }]);
    expect(r.facts[0].payload).toEqual({ routineId: 'r-files0001', title: 'Sort', dueAt: clock });
    // A wake the queue let go of is tried again, with no card at every try.
    r.store.couldNotStart({ id: 'w', botId: A, workspaceId: 'ws-1', reason: { kind: 'routine', routineId: 'r-files0001', dueAt: clock }, priority: 2, enqueuedAt: 1, attempts: 0, state: 'dropped', dropped: { code: 'queue_full' } });
    expect(r.cards).toEqual([]);
    r.store.pauseFiles('r-files0001', 'many');
    expect(get()).toMatchObject({ state: 'paused', paused: { reason: 'files', files: 'many' } });
    expect(r.cards[0]).toMatchObject({ actor: { kind: 'system' }, title: 'Routine paused: Sort', body: expect.stringContaining('more names than wmux watches') });
    expect(r.store.fireFiles('r-files0001', clock)).toBe(false);
    expect(r.store.pause({ kind: 'bot', botId: A, workspaceId: 'ws-1' }, 'r-files0001', false)).toMatchObject({ ok: false, code: 'not_authorized' });
    await r.store.flush();
    r.store.load();
    expect(get()).toMatchObject({ paused: { reason: 'files', files: 'many' } });
    expect(r.store.pause({ kind: 'owner' }, 'r-files0001', false)).toMatchObject({ ok: true, routine: { state: 'active' } });
    expect(get()).not.toHaveProperty('nextDueAt');
  });
});

describe('schedules', () => {
  it('parseSchedule: an interval between the floor and 30 days; a daily time with optional weekdays', () => {
    expect(parseSchedule({ kind: 'interval', everyMs: 15 * MIN })).toEqual({ kind: 'interval', everyMs: 15 * MIN });
    expect(parseSchedule({ kind: 'interval', everyMs: 14 * MIN })).toMatch(/at most every 15 minutes/);
    expect(parseSchedule({ kind: 'interval', everyMs: 31 * 24 * HOUR })).toMatch(/30 days/);
    expect(parseSchedule({ kind: 'interval', everyMs: 1.5 })).toMatch(/whole number/);
    expect(parseSchedule({ kind: 'interval', everyMs: 5_000 }, 1_000)).toEqual({ kind: 'interval', everyMs: 5_000 });
    expect(parseSchedule({ kind: 'daily', hour: 9, minute: 30 })).toEqual({ kind: 'daily', hour: 9, minute: 30 });
    expect(parseSchedule({ kind: 'daily', hour: 9, minute: 0, weekdays: [5, 1, 1] })).toEqual({ kind: 'daily', hour: 9, minute: 0, weekdays: [1, 5] });
    expect(parseSchedule({ kind: 'daily', hour: 9, minute: 0, weekdays: [0, 1, 2, 3, 4, 5, 6] })).toEqual({ kind: 'daily', hour: 9, minute: 0 });
    for (const bad of [{ kind: 'daily', hour: 24, minute: 0 }, { kind: 'daily', hour: 1, minute: 60 }, { kind: 'daily', hour: 1, minute: 0, weekdays: [] }, { kind: 'daily', hour: 1, minute: 0, weekdays: [7] }, { kind: 'cron' }, null]) {
      expect(typeof parseSchedule(bad), JSON.stringify(bad)).toBe('string');
    }
  });

  it('nextSlot / latestSlot: intervals step from the due time; daily slots are local times on allowed days', () => {
    expect(nextSlot(hourly, 1000)).toBe(1000 + HOUR);
    expect(latestSlot(hourly, 1000, 1000 + 3.5 * HOUR)).toBe(1000 + 3 * HOUR);
    expect(latestSlot(hourly, 1000, 500)).toBe(1000);
    const nine: RoutineSchedule = { kind: 'daily', hour: 9, minute: 0 };
    const today9 = new Date(2026, 9, 13, 9, 0).getTime();
    expect(nextSlot(nine, clock)).toBe(today9);
    expect(nextSlot(nine, today9)).toBe(new Date(2026, 9, 14, 9, 0).getTime());
    // Tuesday 2026-10-13: a Mondays-only routine waits until next Monday.
    expect(nextSlot({ ...nine, weekdays: [1] }, clock)).toBe(new Date(2026, 9, 19, 9, 0).getTime());
    expect(latestSlot(nine, today9, new Date(2026, 9, 16, 12, 0).getTime())).toBe(new Date(2026, 9, 16, 9, 0).getTime());
    expect(scheduleLabel(hourly)).toBe('every 1 h');
    expect(scheduleLabel({ kind: 'interval', everyMs: 15 * MIN })).toBe('every 15 min');
    expect(scheduleLabel({ ...nine, weekdays: [1, 3] })).toBe('Mon, Wed at 09:00');
  });
});

describe('RoutineStore', () => {
  it('a bot creates a routine: active, due one interval on, a routine card in its room, a routines-changed event', () => {
    const r = rig();
    const res = set(r);
    expect(res).toMatchObject({ ok: true, routine: { id: 'r-test000001', botId: A, workspaceId: 'ws-1', state: 'active', nextDueAt: clock + HOUR } });
    expect(r.cards).toEqual([expect.objectContaining({
      workspaceId: 'ws-1', threadId: 'general', kind: 'routine', actor: { kind: 'bot', workspaceId: 'ws-1', botId: A },
      title: 'Routine created: Check PRs', refs: { routineId: 'r-test000001', botId: A },
    })]);
    expect(r.cards[0].body).toContain('every 1 h');
    expect(r.events).toEqual([{ type: 'routines-changed', botId: A }]);
    expect(r.store.list(A)).toHaveLength(1);
    expect(r.store.list(B)).toHaveLength(0);
  });

  it('refuses bad fields, keeps a create idempotent by its key, and caps routines per bot', () => {
    const r = rig();
    expect(set(r, A, { title: '' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(set(r, A, { prompt: 'x'.repeat(ROUTINE_LIMITS.PROMPT_MAX + 1) })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(set(r, A, { prompt: 'bad\u0007bell' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(set(r, A, { schedule: { kind: 'interval', everyMs: MIN } })).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(set(r, A, { threadId: 'nope' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    const first = set(r, A, { clientRoutineId: 'wake:w-1:r1' });
    const again = set(r, A, { clientRoutineId: 'wake:w-1:r1' });
    expect(again).toEqual(first);
    for (let i = 1; i < ROUTINE_LIMITS.MAX_PER_BOT; i++) expect(set(r).ok).toBe(true);
    expect(set(r)).toMatchObject({ ok: false, code: 'too_many' });
    expect(set(r, B).ok).toBe(true);
  });

  it('a bot changes only its own routine', () => {
    const r = rig();
    const made = set(r);
    if (!made.ok) throw new Error('create');
    clock += 10 * MIN;
    const changed = set(r, A, { routineId: made.routine.id, title: 'Check PRs and CI', schedule: { kind: 'interval', everyMs: 30 * MIN } });
    expect(changed).toMatchObject({ ok: true, routine: { title: 'Check PRs and CI', nextDueAt: clock + 30 * MIN } });
    expect(r.cards.at(-1)?.title).toBe('Routine changed: Check PRs and CI');
    expect(set(r, B, { routineId: made.routine.id })).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('runs in the bot\'s 1:1 once its thread is no longer the bot\'s to post in', async () => {
    let closed: 'left' | 'deleted' | 'unreadable' | null = null;
    const r = rig({ closedThread: () => closed });
    const made = set(r, A, { threadId: 'group:grp-0000aaaa' });
    if (!made.ok) throw new Error('create');
    for (const now of [null, 'left', 'left'] as const) { closed = now; clock += HOUR; r.store.tick(); }
    expect(r.wakes.map((w) => w.threadId)).toEqual(['group:grp-0000aaaa', `dm:${A}`, `dm:${A}`]);
    // Said there once, with why, and not again after a restart.
    const said = () => r.cards.filter((c) => c.title.startsWith('Routine reports here now')).map((c) => [c.threadId, c.body?.split('\n')[0]]);
    const once = [`dm:${A}`, 'Its bot is no longer in the group chat it was set in.'];
    expect(said()).toEqual([once]);
    await r.store.flush();
    const again = r.make();
    again.load();
    clock += HOUR;
    again.tick();
    expect(said()).toEqual([once]);
    // Back in, and then the chat is deleted: said again.
    for (const now of [null, 'deleted'] as const) { closed = now; clock += HOUR; again.tick(); }
    expect(said()).toEqual([once, [`dm:${A}`, 'The group chat it was set in was deleted.']]);
    // Each time it is back, its group is told once.
    for (const now of [null, null, 'unreadable', null] as const) { closed = now; clock += HOUR; again.tick(); }
    expect(said().at(-1)).toEqual([`dm:${A}`, 'The saved list of group chats cannot be read, so the one it was set in is closed for now.']);
    expect(r.cards.filter((c) => c.title.startsWith('Routine reports here again')).map((c) => c.threadId)).toEqual(Array(3).fill('group:grp-0000aaaa'));
    closed = 'deleted';
    r.cards.length = 1;
    // And is told of there: a run that did not start, and a change.
    r.store.couldNotStart({ id: 'w', botId: A, workspaceId: 'ws-1', reason: { kind: 'routine', routineId: made.routine.id, dueAt: clock }, priority: 2, enqueuedAt: 1, attempts: 0, state: 'dropped', dropped: { code: 'queue_full' } });
    r.store.pause({ kind: 'owner' }, made.routine.id, true);
    expect(r.cards.slice(1).map((c) => c.threadId)).toEqual([`dm:${A}`, `dm:${A}`]);
  });

  it('a move is told again though the count of them was lost, as by an older wmux', async () => {
    let closed: 'left' | null = null;
    const r = rig({ closedThread: () => closed });
    const made = set(r, A, { threadId: 'group:grp-0000aaaa' });
    if (!made.ok) throw new Error('create');
    await r.store.flush();
    const before = fs.readFileSync(routinesPath(dir), 'utf8');
    for (const now of ['left', null] as const) { closed = now; clock += HOUR; r.store.tick(); }
    await r.store.flush();
    fs.writeFileSync(routinesPath(dir), before);
    const again = r.make();
    again.load();
    for (const now of ['left', 'left', null] as const) { closed = now; clock += HOUR; again.tick(); }
    const said = () => r.cards.filter((c) => c.title.startsWith('Routine reports here')).map((c) => c.title.split(':')[0].split(' ').at(-1));
    expect(said()).toEqual(['now', 'again', 'now', 'again']);
    // An older wmux told of its way back with a card that has no key.
    closed = 'left';
    clock += HOUR;
    again.tick();
    await again.flush();
    const told = r.cards.filter((c) => c.title.startsWith('Routine reports here again')).at(-1)!;
    r.cards.push({ ...told, clientPostId: undefined } as RoomCardInput);
    fs.writeFileSync(routinesPath(dir), before);
    const third = r.make();
    third.load();
    clock += HOUR;
    third.tick();
    expect(said().slice(-3)).toEqual(['now', 'again', 'now']);
  });

  it('set for General while that is a group chat its bot is not in, it is kept in the 1:1 from the start', () => {
    let closed: 'left' | 'unreadable' | null = 'left';
    const r = rig({ closedThread: (_bot, thread) => (thread === 'general' ? closed : null) });
    for (const params of [{}, { threadId: 'general' }]) expect(set(r, A, params)).toMatchObject({ ok: true, routine: { threadId: `dm:${A}` } });
    // One that is there already is only away for now, also when its words change.
    closed = null;
    const made = set(r, A, {});
    if (!made.ok) throw new Error('create');
    closed = 'left';
    expect(set(r, A, { routineId: made.routine.id, prompt: 'Other words.' })).toMatchObject({ ok: true, routine: { prompt: 'Other words.' } });
    expect(r.store.get(made.routine.id)?.threadId).toBeUndefined();
    // Only for now: it is set where it was asked for.
    for (const now of ['unreadable', null] as const) { closed = now; const s = set(r, A, {}); expect(s.ok && s.routine.threadId).toBeUndefined(); }
  });

  it('a change that names no thread leaves the routine where it is, in the 1:1 too', () => {
    let closed: 'left' | null = 'left';
    const r = rig({ closedThread: (_bot, thread) => (thread === 'general' ? closed : null) });
    for (const [params, at] of [[{}, `dm:${A}`], [{ threadId: 'group:grp-0000aaaa' }, 'group:grp-0000aaaa']] as const) {
      closed = 'left';
      const made = set(r, A, params);
      if (!made.ok) throw new Error('create');
      closed = null;
      expect(set(r, A, { routineId: made.routine.id, prompt: 'Other words.' }), at).toMatchObject({ ok: true, routine: { prompt: 'Other words.', threadId: at } });
      expect(set(r, A, { routineId: made.routine.id, threadId: 'general' })).toMatchObject({ ok: true, routine: { threadId: 'general' } });
    }
  });

  it('a move counts as told once its card is stored, and a quit right after it tells it no second time', async () => {
    let closed: 'left' | null = null;
    const r = rig({ closedThread: () => closed });
    const made = set(r, A, { threadId: 'group:grp-0000aaaa' });
    if (!made.ok) throw new Error('create');
    await r.store.flush();
    const before = fs.readFileSync(routinesPath(dir), 'utf8');
    const said = () => r.cards.filter((c) => c.title.startsWith('Routine reports here')).map((c) => [c.title.split(':')[0], c.threadId]);
    closed = 'left';
    r.state.full = true;
    clock += HOUR;
    r.store.tick();
    // It runs in the 1:1 all the same.
    expect([said(), r.wakes.at(-1)?.threadId]).toEqual([[], `dm:${A}`]);
    r.state.full = false;
    clock += HOUR;
    r.store.tick();
    const moved = ['Routine reports here now', `dm:${A}`];
    expect(said()).toEqual([moved]);
    // The card was stored, and what says that it was is lost.
    await r.store.flush();
    const after = fs.readFileSync(routinesPath(dir), 'utf8');
    fs.writeFileSync(routinesPath(dir), before);
    const again = r.make();
    again.load();
    clock += HOUR;
    again.tick();
    expect(said()).toEqual([moved]);
    // The way back the same, and the next move is told again.
    fs.writeFileSync(routinesPath(dir), after);
    const third = r.make();
    third.load();
    const back = ['Routine reports here again', 'group:grp-0000aaaa'];
    for (const [now, full] of [[null, true], [null, false], [null, false], ['left', false]] as const) { closed = now; r.state.full = full; clock += HOUR; third.tick(); }
    expect(said()).toEqual([moved, back, moved]);
  });

  it('one set in General, which names no thread, moves as one in any other group chat', () => {
    const asked: string[] = [];
    let closed: 'left' | null = null;
    const r = rig({ closedThread: (_bot, thread) => { asked.push(thread); return closed; } });
    if (!set(r, A).ok) throw new Error('create');
    closed = 'left';
    clock += HOUR;
    r.store.tick();
    expect([r.wakes.at(-1)?.threadId, new Set(asked)]).toEqual([`dm:${A}`, new Set(['general'])]);
    expect(r.cards.filter((c) => c.title.startsWith('Routine reports here now')).map((c) => c.threadId)).toEqual([`dm:${A}`]);
  });

  it('fires when due: a directed schedule.fired fact and a routine wake for its bot only; then the next slot', () => {
    const r = rig();
    const made = set(r, A, { threadId: 'pr:github.com/acme/app#4' });
    if (!made.ok) throw new Error('create');
    expect(r.store.tick()).toEqual([]);
    clock += HOUR;
    expect(r.store.tick()).toEqual([made.routine.id]);
    const due = clock;
    expect(r.facts).toEqual([expect.objectContaining({
      kind: 'schedule.fired', workspaceId: 'ws-1', ref: { botId: A, scheduleId: `routine:${made.routine.id}@${due}` }, actor: { kind: 'system' },
    })]);
    expect(r.wakes).toEqual([{ botId: A, workspaceId: 'ws-1', reason: { kind: 'routine', routineId: made.routine.id, dueAt: due }, priority: 2, threadId: 'pr:github.com/acme/app#4' }]);
    expect(r.store.get(made.routine.id)).toMatchObject({ lastFiredAt: due, nextDueAt: due + HOUR });
    expect(r.store.tick()).toEqual([]);
  });

  it('a run of missed slots fires once, at the latest slot, after a restart too', async () => {
    const r = rig();
    const made = set(r);
    if (!made.ok) throw new Error('create');
    const created = clock;
    await r.store.flush();
    clock = created + 5.5 * HOUR;
    const again = r.make();
    again.load();
    expect(again.tick()).toEqual([made.routine.id]);
    expect(r.wakes).toHaveLength(1);
    expect(r.wakes[0].reason).toEqual({ kind: 'routine', routineId: made.routine.id, dueAt: created + 5 * HOUR });
    expect(again.get(made.routine.id)?.nextDueAt).toBe(created + 6 * HOUR);
    expect(again.tick()).toEqual([]);
  });

  it('a slot of a bot that cannot run is skipped, not queued: off, parked by hand or by error, or Run bots off', () => {
    for (const [why, bot, enabled] of [
      ['disabled', profile(A, { enabled: false }), true],
      ['parked', profile(A, { parked: { reason: 'human', at: 1 } }), true],
      ['error', profile(A, { parked: { reason: 'error', at: 1 } }), true],
      ['factory off', profile(A), false],
      ['gone', profile(B), true],
    ] as const) {
      const r = rig({ bots: [bot], enabled });
      const made = set(r);
      if (!made.ok) throw new Error('create');
      clock += HOUR;
      expect(r.store.tick(), why).toEqual([]);
      expect(r.wakes, why).toEqual([]);
      expect(r.store.get(made.routine.id)?.nextDueAt, why).toBe(clock + HOUR);
      clock -= HOUR;
    }
    // A bot out of turns still gets its wake; the budget judges it there.
    const r = rig({ bots: [profile(A, { parked: { reason: 'budget', at: 1 } })] });
    set(r);
    clock += HOUR;
    expect(r.store.tick()).toHaveLength(1);
  });

  it('pause and resume: a bot its own (cards), the owner any; a resumed routine counts from now', () => {
    const r = rig();
    const made = set(r);
    if (!made.ok) throw new Error('create');
    expect(r.store.pause({ kind: 'bot', botId: B, workspaceId: 'ws-1' }, made.routine.id, true)).toMatchObject({ ok: false, code: 'not_found' });
    expect(r.store.pause({ kind: 'bot', botId: A, workspaceId: 'ws-1' }, 'bad', true)).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(r.store.pause({ kind: 'bot', botId: A, workspaceId: 'ws-1' }, made.routine.id, 'yes')).toMatchObject({ ok: false, code: 'invalid_argument' });
    const paused = r.store.pause({ kind: 'bot', botId: A, workspaceId: 'ws-1' }, made.routine.id, true);
    expect(paused).toMatchObject({ ok: true, routine: { state: 'paused', paused: { reason: 'bot', at: clock } } });
    expect(paused.ok && paused.routine.nextDueAt).toBeUndefined();
    expect(r.cards.at(-1)?.title).toBe('Routine paused: Check PRs');
    clock += 3 * HOUR;
    expect(r.store.tick()).toEqual([]);
    const resumed = r.store.pause({ kind: 'owner' }, made.routine.id, false);
    expect(resumed).toMatchObject({ ok: true, routine: { state: 'active', nextDueAt: clock + HOUR } });
    expect(r.cards.at(-1)).toMatchObject({ title: 'Routine resumed: Check PRs', actor: { kind: 'human' } });
    expect(r.store.tick()).toEqual([]);
  });

  it('pauseFor / resumeFor: a stop does not lift with a park or an off switch; those lift with their cause', () => {
    const bots = [profile(A), profile(B)];
    const r = rig({ bots });
    const a = set(r, A);
    const b = set(r, B);
    if (!a.ok || !b.ok) throw new Error('create');
    const cardsBefore = r.cards.length;
    expect(r.store.pauseFor(A, 'stop')).toBe(1);
    expect(r.cards.slice(cardsBefore)).toEqual([expect.objectContaining({ title: 'Routine paused (stopped): Check PRs', actor: { kind: 'system' } })]);
    expect(r.store.pauseFor(B, 'park')).toBe(1);
    expect(r.cards).toHaveLength(cardsBefore + 1);
    expect(r.store.resumeFor(A, 'park')).toBe(0);
    expect(r.store.resumeFor(B, 'park')).toBe(1);
    expect(r.store.get(a.routine.id)?.state).toBe('paused');
    // Run bots off pauses every active one; on again resumes those of bots that are on.
    expect(r.store.pauseFor(undefined, 'off')).toBe(1);
    bots[1] = profile(B, { enabled: false });
    expect(r.store.resumeFor(undefined, 'off')).toBe(0);
    bots[1] = profile(B);
    expect(r.store.resumeFor(undefined, 'off')).toBe(1);
    expect(r.store.get(b.routine.id)).toMatchObject({ state: 'active', nextDueAt: clock + HOUR });
    expect(r.store.get(a.routine.id)).toMatchObject({ state: 'paused', paused: { reason: 'stop' } });
  });

  it('a pause takes back the routine\'s wake still queued; a stop that stays takes over a park or off pause, the owner\'s Stop does not', () => {
    const r = rig();
    const a = set(r, A);
    const b = set(r, B);
    if (!a.ok || !b.ok) throw new Error('create');
    clock += HOUR;
    r.store.tick();
    expect(r.queued.map((w) => [w.botId, w.state])).toEqual([[A, 'queued'], [B, 'queued']]);
    expect(r.store.pauseFor(A, 'stop')).toBe(1);
    expect(r.queued.map((w) => [w.botId, w.state])).toEqual([[A, 'dropped'], [B, 'queued']]);
    // Parked, then stopped: lifting the park does not resume it.
    expect(r.store.pauseFor(B, 'park')).toBe(1);
    expect(r.queued[1].state).toBe('dropped');
    expect(r.store.pauseFor(B, 'stop', new Set([B]))).toBe(0);
    expect(r.store.get(b.routine.id)).toMatchObject({ state: 'paused', paused: { reason: 'park' } });
    expect(r.store.pauseFor(B, 'stop')).toBe(1);
    expect(r.store.get(b.routine.id)).toMatchObject({ state: 'paused', paused: { reason: 'stop', stays: true } });
    expect(r.store.resumeFor(B, 'park')).toBe(0);
    expect(r.store.resumeFor(undefined, 'off')).toBe(0);
    // A stop again changes nothing; a bot's own pause is left as it is.
    expect(r.store.pauseFor(B, 'stop')).toBe(0);
  });

  it('resuming a rested bot brings back what the stop, an older build\'s stop or a park paused, at the next slot, also across a restart', async () => {
    const r = rig();
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const x = set(r, A);
      if (!x.ok) throw new Error('create');
      ids.push(x.routine.id);
    }
    const [stopped, byOwner, stays, parked, off] = ids;
    r.store.pause({ kind: 'owner' }, byOwner, true);
    // One paused by the bots' off switch, one by stop_my_work, one by a park: set on disk.
    r.store.pauseFor(A, 'stop', new Set([A]));
    await r.store.flush();
    const file = routinesPath(dir);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const at = (id: string) => saved.routines.find((x: { id: string }) => x.id === id);
    at(stays).paused.stays = true;
    at(parked).paused.reason = 'park';
    at(off).paused.reason = 'off';
    fs.writeFileSync(file, JSON.stringify(saved));
    clock += 5 * HOUR + 10 * MIN;
    const again = r.make();
    again.load();
    // The owner pauses one of the stopped ones during the rest: it stays paused.
    again.pause({ kind: 'owner' }, ids[5], true);
    onBotLifecycle(again, A, 'resumed_rest');
    const state = (id: string) => again.get(id)?.state;
    expect(ids.map(state)).toEqual(['active', 'paused', 'paused', 'active', 'paused', 'paused']);
    expect(again.get(stopped)?.nextDueAt).toBeGreaterThan(clock);
    // No catch-up run for the slots slept through.
    expect(again.tick()).toEqual([]);
  });

  it('Stop all takes over the off pause of a bot that is off, not put to rest: turned on, its routine stays paused', () => {
    const r = rig();
    const on = set(r, A);
    const off = set(r, B);
    if (!on.ok || !off.ok) throw new Error('create');
    onBotLifecycle(r.store, B, 'disabled');
    expect(r.store.pauseFor(undefined, 'stop', new Set([A]))).toBe(2);
    expect(r.store.get(off.routine.id)).toMatchObject({ state: 'paused', paused: { reason: 'stop', stays: true } });
    onBotLifecycle(r.store, B, 'enabled');
    expect(r.store.get(off.routine.id)?.state).toBe('paused');
    // The one put to rest comes back with its Resume.
    onBotLifecycle(r.store, A, 'resumed_rest');
    expect(r.store.get(on.routine.id)?.state).toBe('active');
  });

  it('a plain Resume leaves a stopped routine paused', () => {
    const r = rig();
    const a = set(r, A);
    if (!a.ok) throw new Error('create');
    r.store.pauseFor(A, 'stop', new Set([A]));
    onBotLifecycle(r.store, A, 'resumed');
    expect(r.store.get(a.routine.id)?.state).toBe('paused');
  });

  it('a pause also takes back the routine\'s wake parked with its bot, so a resumed bot does not run it', () => {
    const r = rig();
    const a = set(r, A);
    if (!a.ok) throw new Error('create');
    clock += HOUR;
    r.store.tick();
    r.queued[0].state = 'parked';
    r.store.pause({ kind: 'owner' }, a.routine.id, true);
    expect(r.queued.map((w) => w.state)).toEqual(['dropped']);
  });

  it('a removed bot\'s routines go; the store reloads what it wrote and drops what is malformed', async () => {
    const r = rig();
    set(r, A);
    set(r, B);
    expect(r.store.removeBot(A)).toBe(1);
    await r.store.flush();
    const raw = JSON.parse(fs.readFileSync(routinesPath(dir), 'utf8')) as { version: number; routines: unknown[] };
    raw.routines.push({ id: 'not-an-id' }, { ...(raw.routines[0] as object), id: 'r-dupe0000001', schedule: { kind: 'cron' } });
    fs.writeFileSync(routinesPath(dir), JSON.stringify(raw));
    const again = r.make();
    again.load();
    expect(again.list().map((x) => x.botId)).toEqual([B]);
    fs.writeFileSync(routinesPath(dir), JSON.stringify({ version: 2, routines: [] }));
    expect(() => r.make().load()).toThrow(/version/);
  });

  it('the timer is armed for the earliest due routine, at most a minute out', () => {
    const r = rig();
    r.store.start();
    expect(r.timers).toHaveLength(0);
    set(r, A, { schedule: { kind: 'interval', everyMs: 20 * MIN } });
    expect(r.timers.at(-1)?.ms).toBe(60_000);
    clock += 19.9 * MIN;
    r.timers.at(-1)?.fn();
    expect(r.timers.at(-1)?.ms).toBe(6_000);
    clock += 0.1 * MIN;
    r.timers.at(-1)?.fn();
    expect(r.wakes).toHaveLength(1);
    r.store.dispose();
  });
});

describe('one-time routines and quiet hours', () => {
  const at = (d: number, h: number, m = 0) => new Date(2026, 9, d, h, m).getTime();

  it('parseSchedule: a once time is ISO 8601 or epoch ms, ahead of now and within a year; a stored one may be past', () => {
    expect(parseSchedule({ kind: 'once', at: '2026-10-16T09:00' }, 1, clock)).toEqual({ kind: 'once', at: at(16, 9) });
    expect(parseSchedule({ kind: 'once', at: '2026-10-16T09:00:00Z' }, 1, clock)).toEqual({ kind: 'once', at: Date.UTC(2026, 9, 16, 9) });
    expect(parseSchedule({ kind: 'once', at: at(16, 9) }, 1, clock)).toEqual({ kind: 'once', at: at(16, 9) });
    expect(parseSchedule({ kind: 'once', at: '2026-10-12T09:00' }, 1, clock)).toMatch(/future/);
    expect(parseSchedule({ kind: 'once', at: clock + 366 * 24 * HOUR }, 1, clock)).toMatch(/year/);
    for (const bad of ['2026-10-16', 'Friday 9am', '2026-10-16T25:00', 1.5, undefined]) {
      expect(typeof parseSchedule({ kind: 'once', at: bad }, 1, clock), String(bad)).toBe('string');
    }
    expect(parseSchedule({ kind: 'once', at: at(1, 9) })).toEqual({ kind: 'once', at: at(1, 9) });
    expect(nextSlot({ kind: 'once', at: at(16, 9) }, at(17, 9))).toBe(at(16, 9));
    expect(scheduleLabel({ kind: 'once', at: at(16, 9) })).toBe('once on 2026-10-16 at 09:00');
  });

  it('parseQuietHours / inQuietHours: HH:MM pairs, start inclusive, end exclusive, wrapping past midnight', () => {
    expect(parseQuietHours(undefined)).toBeUndefined();
    expect(parseQuietHours({ start: '22:00', end: '07:00' })).toEqual({ start: '22:00', end: '07:00' });
    for (const bad of [{ start: '22:00' }, { start: '24:00', end: '07:00' }, { start: '9:00', end: '10:00' }, { start: '08:00', end: '08:00' }, 'night', null]) {
      expect(typeof parseQuietHours(bad), JSON.stringify(bad)).toBe('string');
    }
    const night = { start: '22:00', end: '07:00' };
    expect([at(13, 21, 59), at(13, 22), at(13, 23, 30), at(14, 2), at(14, 6, 59), at(14, 7), at(14, 12)].map((t) => inQuietHours(night, t)))
      .toEqual([false, true, true, true, true, false, false]);
    const lunch = { start: '12:00', end: '13:00' };
    expect([at(13, 11, 59), at(13, 12), at(13, 12, 59), at(13, 13)].map((t) => inQuietHours(lunch, t))).toEqual([false, true, true, false]);
  });

  it('a once routine fires at its time, is then done, and never fires again, after a restart too', async () => {
    const r = rig();
    const made = set(r, A, { schedule: { kind: 'once', at: '2026-10-13T09:30' } });
    if (!made.ok) throw new Error('create');
    expect(made.routine).toMatchObject({ state: 'active', nextDueAt: at(13, 9, 30) });
    clock = at(13, 9, 30);
    expect(r.store.tick()).toEqual([made.routine.id]);
    expect(r.wakes[0].reason).toEqual({ kind: 'routine', routineId: made.routine.id, dueAt: at(13, 9, 30) });
    expect(r.store.get(made.routine.id)).toMatchObject({ state: 'done', done: { reason: 'fired', at: clock }, lastFiredAt: clock });
    expect(r.store.get(made.routine.id)?.nextDueAt).toBeUndefined();
    clock += 24 * HOUR;
    expect(r.store.tick()).toEqual([]);
    await r.store.flush();
    const again = r.make();
    again.load();
    expect(again.tick()).toEqual([]);
    expect(r.wakes).toHaveLength(1);
    // A done one cannot resume, and a new time runs it again.
    expect(again.pause({ kind: 'owner' }, made.routine.id, false)).toMatchObject({ ok: false, code: 'invalid_argument' });
    const rearm = (s: RoutineStore) => s.set({ botId: A, workspaceId: 'ws-1' }, { routineId: made.routine.id, title: 'Standup', prompt: 'Remind me.', schedule: { kind: 'once', at: at(15, 9) } });
    const rearmed = rearm(r.store);
    expect(rearmed).toMatchObject({ ok: true, routine: { state: 'active', nextDueAt: at(15, 9) } });
    expect(rearmed.ok && rearmed.routine.done).toBeUndefined();
    // A done one does not count toward the cap, until it is re-armed.
    for (let i = 0; i < ROUTINE_LIMITS.MAX_PER_BOT; i++) expect(set({ ...r, store: again }).ok).toBe(true);
    expect(set({ ...r, store: again })).toMatchObject({ ok: false, code: 'too_many' });
    expect(rearm(again)).toMatchObject({ ok: false, code: 'too_many' });
  });

  it('a once routine missed while the app was closed fires on start within the grace window, else is done as missed', async () => {
    for (const [late, outcome] of [[ONCE_GRACE_MS - MIN, 'fired'], [ONCE_GRACE_MS + MIN, 'missed']] as const) {
      fs.rmSync(routinesPath(dir), { force: true });
      clock = at(13, 8);
      const r = rig();
      const made = set(r, A, { schedule: { kind: 'once', at: at(13, 9) } });
      if (!made.ok) throw new Error('create');
      await r.store.flush();
      clock = at(13, 9) + late;
      const again = r.make();
      again.load();
      expect(again.tick(), outcome).toEqual(outcome === 'fired' ? [made.routine.id] : []);
      expect(r.wakes, outcome).toHaveLength(outcome === 'fired' ? 1 : 0);
      expect(again.get(made.routine.id), outcome).toMatchObject({ state: 'done', done: { reason: outcome } });
      if (outcome === 'missed') expect(r.cards.at(-1)).toMatchObject({ title: 'Routine missed: Check PRs', actor: { kind: 'system' } });
      await again.flush();
    }
  });

  it('a once routine whose bot cannot run at its time is missed, not held', () => {
    const r = rig({ bots: [profile(A, { enabled: false })] });
    const made = set(r, A, { schedule: { kind: 'once', at: at(13, 9) } });
    if (!made.ok) throw new Error('create');
    clock = at(13, 9);
    expect(r.store.tick()).toEqual([]);
    expect(r.store.get(made.routine.id)).toMatchObject({ state: 'done', done: { reason: 'missed' } });
  });

  it('an interval slot inside quiet hours is skipped, not queued; a daily or once routine runs through them', () => {
    clock = at(13, 20);
    const r = rig();
    const quietHours = { start: '22:00', end: '07:00' };
    const hourlyRoutine = set(r, A, { quietHours });
    const daily = set(r, A, { schedule: { kind: 'daily', hour: 23, minute: 0 }, quietHours });
    const once = set(r, A, { schedule: { kind: 'once', at: at(14, 2) }, quietHours });
    if (!hourlyRoutine.ok || !daily.ok || !once.ok) throw new Error('create');
    expect(r.cards[0].body).toContain('every 1 h, quiet 22:00–07:00');
    const firedAt = (h: number, d = 13) => { clock = at(d, h); return r.store.tick(); };
    expect(firedAt(21)).toEqual([hourlyRoutine.routine.id]);
    expect(firedAt(22)).toEqual([]);
    expect(firedAt(23)).toEqual([daily.routine.id]);
    expect(firedAt(2, 14)).toEqual([once.routine.id]);
    expect(r.store.get(hourlyRoutine.routine.id)?.nextDueAt).toBe(at(14, 3));
    expect(firedAt(6, 14)).toEqual([]);
    expect(firedAt(7, 14)).toEqual([hourlyRoutine.routine.id]);
    expect(set(r, A, { quietHours: { start: '22:00', end: '22:00' } })).toMatchObject({ ok: false, code: 'invalid_argument' });
  });

  it('a pause or stop takes back a fired once routine\'s wake still waiting; it is then missed', () => {
    const r = rig();
    const a = set(r, A, { schedule: { kind: 'once', at: at(13, 9) } });
    const b = set(r, B, { schedule: { kind: 'once', at: at(13, 9) } });
    if (!a.ok || !b.ok) throw new Error('create');
    clock = at(13, 9);
    expect(r.store.tick()).toEqual([a.routine.id, b.routine.id]);
    expect(r.queued.map((w) => w.state)).toEqual(['queued', 'queued']);
    // Stop bot A: its waiting wake goes, the other bot's stays.
    r.store.pauseFor(A, 'stop');
    expect(r.queued.map((w) => w.state)).toEqual(['dropped', 'queued']);
    expect(r.store.get(a.routine.id)).toMatchObject({ state: 'done', done: { reason: 'missed' } });
    // The owner pauses B's routine: same.
    expect(r.store.pause({ kind: 'owner' }, b.routine.id, true)).toMatchObject({ ok: true, routine: { state: 'done', done: { reason: 'missed' } } });
    expect(r.queued.map((w) => w.state)).toEqual(['dropped', 'dropped']);
    expect(r.cards.at(-1)).toMatchObject({ title: 'Routine paused: Check PRs', actor: { kind: 'human' } });
  });

  it('re-arming a done once routine takes back the wake of its last firing still waiting', () => {
    const r = rig();
    const made = set(r, A, { schedule: { kind: 'once', at: at(13, 9) } });
    if (!made.ok) throw new Error('create');
    clock = at(13, 9);
    r.store.tick();
    expect(r.queued.map((w) => w.state)).toEqual(['queued']);
    const rearmed = r.store.set({ botId: A, workspaceId: 'ws-1' }, { routineId: made.routine.id, title: 'Later', prompt: 'New prompt.', schedule: { kind: 'once', at: at(13, 10) } });
    expect(rearmed).toMatchObject({ ok: true, routine: { state: 'active', nextDueAt: at(13, 10) } });
    expect(r.queued.map((w) => w.state)).toEqual(['dropped']);
    clock = at(13, 10);
    expect(r.store.tick()).toEqual([made.routine.id]);
    expect(r.queued.map((w) => w.state)).toEqual(['dropped', 'queued']);
  });

  it('a once routine resumed after its time is missed, not caught up; one resumed before it still fires', () => {
    const r = rig();
    const late = set(r, A, { schedule: { kind: 'once', at: at(13, 9) } });
    const early = set(r, A, { schedule: { kind: 'once', at: at(13, 11) } });
    if (!late.ok || !early.ok) throw new Error('create');
    clock = at(13, 8, 30);
    expect(r.store.pauseFor(A, 'park')).toBe(2);
    clock = at(13, 10);
    expect(r.store.resumeFor(A, 'park')).toBe(2);
    expect(r.store.get(late.routine.id)).toMatchObject({ state: 'done', done: { reason: 'missed', at: clock } });
    expect(r.store.get(late.routine.id)).not.toHaveProperty('paused');
    expect(r.cards.at(-1)).toMatchObject({ title: 'Routine missed: Check PRs', actor: { kind: 'system' } });
    expect(r.store.get(early.routine.id)).toMatchObject({ state: 'active', nextDueAt: at(13, 11) });
    expect(r.store.tick()).toEqual([]);
    expect(r.wakes).toEqual([]);
    // The owner's own resume after its time: missed too, with no "resumed" card.
    r.store.pause({ kind: 'owner' }, early.routine.id, true);
    clock = at(13, 12);
    const cards = r.cards.length;
    expect(r.store.pause({ kind: 'owner' }, early.routine.id, false)).toMatchObject({ ok: true, routine: { state: 'done', done: { reason: 'missed' } } });
    expect(r.cards.slice(cards).map((c) => c.title)).toEqual(['Routine missed: Check PRs']);
  });

  it('any change to a routine takes back its wake still waiting', () => {
    const r = rig();
    const made = set(r);
    if (!made.ok) throw new Error('create');
    clock += HOUR;
    expect(r.store.tick()).toEqual([made.routine.id]);
    expect(r.queued.map((w) => w.state)).toEqual(['queued']);
    const changed = set(r, A, { routineId: made.routine.id, prompt: 'Remind me once.', schedule: { kind: 'once', at: clock + 2 * HOUR } });
    expect(changed).toMatchObject({ ok: true, routine: { state: 'active', nextDueAt: clock + 2 * HOUR } });
    expect(r.queued.map((w) => w.state)).toEqual(['dropped']);
  });

  it('a done routine is dropped seven days after it ended while the app stays open', () => {
    const r = rig();
    r.store.start();
    const made = set(r, A, { schedule: { kind: 'once', at: at(13, 9) } });
    if (!made.ok) throw new Error('create');
    clock = at(13, 9);
    r.timers.at(-1)?.fn();
    expect(r.store.get(made.routine.id)?.state).toBe('done');
    // With only a done routine left the timer still runs, and prunes it.
    const eventsBefore = r.events.length;
    clock += 6 * 24 * HOUR;
    r.timers.at(-1)?.fn();
    expect(r.store.list(A)).toHaveLength(1);
    clock += 24 * HOUR + MIN;
    r.timers.at(-1)?.fn();
    expect(r.store.list(A)).toEqual([]);
    expect(r.events.slice(eventsBefore)).toEqual([{ type: 'routines-changed', botId: A }]);
    r.store.dispose();
  });

  it('a stored routine without the new fields loads unchanged; a malformed quietHours drops the row', async () => {
    const r = rig();
    const made = set(r);
    if (!made.ok) throw new Error('create');
    await r.store.flush();
    const raw = JSON.parse(fs.readFileSync(routinesPath(dir), 'utf8')) as { version: number; routines: Array<Record<string, unknown>> };
    expect(raw.routines[0]).not.toHaveProperty('quietHours');
    raw.routines.push({ ...raw.routines[0], id: 'r-badquiet0001', quietHours: { start: 'late', end: '07:00' } });
    fs.writeFileSync(routinesPath(dir), JSON.stringify(raw));
    const again = r.make();
    again.load();
    expect(again.list()).toEqual([made.routine]);
  });
});

describe('the owner\'s routines', () => {
  it('the author is kept on reload; one an older build rewrote without it reads as the bot\'s', async () => {
    const r = rig();
    const owner = r.store.ownerSet({ botId: A, workspaceId: 'ws-1' }, { botId: A, title: 'Build', prompt: 'Check the build.', schedule: hourly });
    if (!owner.ok) throw new Error('ownerSet');
    await r.store.flush();
    const again = r.make();
    again.load();
    expect(again.get(owner.routine.id)).toMatchObject({ author: 'owner', threadId: `dm:${A}` });
    // An older build rewrites the file field by field and drops `author`.
    const raw = JSON.parse(fs.readFileSync(routinesPath(dir), 'utf8')) as { routines: Array<Record<string, unknown>> };
    for (const x of raw.routines) delete x.author;
    fs.writeFileSync(routinesPath(dir), JSON.stringify(raw));
    const downgraded = r.make();
    downgraded.load();
    expect(downgraded.get(owner.routine.id)?.author).toBeUndefined();
  });

  it('a refused routine is paused once (reason refused); only the owner resumes it, and a bot never touches the owner\'s', () => {
    const r = rig();
    const made = set(r);
    if (!made.ok) throw new Error('create');
    // Another bot's id pauses nothing.
    r.store.pauseRefused(B, made.routine.id);
    expect(r.store.get(made.routine.id)?.state).toBe('active');
    expect(r.store.pauseRefused(A, made.routine.id)).toBe(true);
    // Already paused for that: nothing new to tell.
    expect(r.store.pauseRefused(A, made.routine.id)).toBe(false);
    expect(r.store.get(made.routine.id)).toMatchObject({ state: 'paused', paused: { reason: 'refused' } });
    r.store.resumeFor(A, 'park');
    expect(r.store.pause({ kind: 'bot', botId: A, workspaceId: 'ws-1' }, made.routine.id, false)).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(r.store.get(made.routine.id)?.state).toBe('paused');
    expect(r.store.pause({ kind: 'owner' }, made.routine.id, false)).toMatchObject({ ok: true, routine: { state: 'active' } });
    const owner = r.store.ownerSet({ botId: A, workspaceId: 'ws-1' }, { botId: A, title: 'Build', prompt: 'Check the build.', schedule: hourly });
    if (!owner.ok) throw new Error('ownerSet');
    expect(r.store.pause({ kind: 'bot', botId: A, workspaceId: 'ws-1' }, owner.routine.id, true)).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('a done one-time routine refused stays done, and its refusal is still told', () => {
    const r = rig();
    const made = set(r, A, { schedule: { kind: 'once', at: clock + HOUR } });
    if (!made.ok) throw new Error('create');
    clock += HOUR;
    r.store.tick();
    expect(r.store.get(made.routine.id)?.state).toBe('done');
    expect(r.store.pauseRefused(A, made.routine.id)).toBe(true);
    expect(r.store.get(made.routine.id)?.state).toBe('done');
  });

  it('run now: an active routine, recorded as fired; with ownerOnly, only one the owner wrote', () => {
    const r = rig();
    const owner = r.store.ownerSet({ botId: A, workspaceId: 'ws-1' }, { botId: A, title: 'Build', prompt: 'Check the build.', schedule: hourly });
    if (!owner.ok) throw new Error('ownerSet');
    expect(r.store.runNow(A, owner.routine.id)).toMatchObject({ ok: true, routine: { lastFiredAt: clock } });
    expect(r.wakes).toHaveLength(1);
    r.store.pause({ kind: 'owner' }, owner.routine.id, true);
    expect(r.store.runNow(A, owner.routine.id)).toMatchObject({ ok: false, message: expect.stringMatching(/paused/) });
    const bots = set(r);
    if (!bots.ok) throw new Error('create');
    expect(r.store.runNow(A, bots.routine.id, { ownerOnly: true })).toMatchObject({ ok: false, code: 'not_found' });
    expect(r.store.runNow(A, bots.routine.id)).toMatchObject({ ok: true });
    expect(r.store.runNow(B, bots.routine.id)).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('run now twice starts one run: the second is refused as already running while the wake is queued, parked or running', () => {
    const r = rig();
    const owner = r.store.ownerSet({ botId: A, workspaceId: 'ws-1' }, { botId: A, title: 'Build', prompt: 'Check the build.', schedule: hourly });
    if (!owner.ok) throw new Error('ownerSet');
    expect(r.store.runNow(A, owner.routine.id)).toMatchObject({ ok: true });
    for (const state of ['queued', 'parked', 'running']) {
      r.queued[0].state = state;
      expect(r.store.runNow(A, owner.routine.id)).toMatchObject({ ok: false, code: 'already_running' });
    }
    expect(r.wakes).toHaveLength(1);
    // Another routine of the same bot still runs.
    const other = r.store.ownerSet({ botId: A, workspaceId: 'ws-1' }, { botId: A, title: 'Lint', prompt: 'Check lint.', schedule: hourly });
    if (!other.ok) throw new Error('ownerSet');
    expect(r.store.runNow(A, other.routine.id)).toMatchObject({ ok: true });
    expect(r.wakes).toHaveLength(2);
  });

  it('run now on a one-time routine uses its one run: its slot does not fire it again', () => {
    const r = rig();
    const owner = r.store.ownerSet({ botId: A, workspaceId: 'ws-1' }, { botId: A, title: 'Once', prompt: 'Check once.', schedule: { kind: 'once', at: clock + HOUR } });
    if (!owner.ok) throw new Error('ownerSet');
    expect(r.store.runNow(A, owner.routine.id)).toMatchObject({ ok: true, routine: { state: 'done' } });
    // A second click while that run waits is told it is running, not that the routine is done.
    expect(r.store.runNow(A, owner.routine.id)).toMatchObject({ ok: false, code: 'already_running' });
    clock += HOUR;
    expect(r.store.tick()).toEqual([]);
    expect(r.wakes).toHaveLength(1);
  });
});

describe('a routine that a changed page starts', () => {
  const page = { id: 'r-page00001', botId: 'bot-00000gone', workspaceId: 'ws-1', title: 'Notices', prompt: 'Tell me.', schedule: { kind: 'page', url: 'https://example.com/a', everyMs: HOUR, word: 'In stock' }, state: 'active', createdAt: 1, updatedAt: 1 };
  it('goes with its bot, also when an older wmux deleted that and nothing else is due', () => {
    const r = rig();
    fs.mkdirSync(path.dirname(routinesPath(dir)), { recursive: true });
    fs.writeFileSync(routinesMorePath(dir), JSON.stringify({ version: 1, routines: [page] }));
    const store = r.make();
    store.load();
    expect(store.list()).toHaveLength(1);
    const n = r.timers.length;
    store.start();
    expect(r.timers.length).toBe(n + 1);
    r.timers.at(-1)!.fn();
    expect(store.list()).toEqual([]);
  });

  it('a part or a word that shows nothing, or hides something, is refused', () => {
    const made = (words: object) => parseSchedule({ kind: 'page', url: 'https://example.com/a', everyMs: HOUR, ...words }, 15 * 60_000);
    for (const hidden of ['\u200b', 'In\u200b stock', '\u202eabc', '\u3164', '\u2062']) for (const key of ['part', 'word']) expect(made({ [key]: hidden }), JSON.stringify(hidden)).toMatch(/do not show/);
    for (const fine of ['In stock', '\uc7ac\uace0 \uc788\uc74c', '\u2764\ufe0f sale', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}']) expect(made({ word: fine }), fine).toMatchObject({ word: fine });
  });

  it('the words it watches for count as words of its own, as the title and the prompt do', () => {
    const r = rig();
    fs.mkdirSync(path.dirname(routinesPath(dir)), { recursive: true });
    fs.writeFileSync(routinesMorePath(dir), JSON.stringify({ version: 1, routines: [{ ...page, botId: A }] }));
    const store = r.make();
    store.load();
    expect(store.textsOf(A)).toEqual(['Notices', 'Tell me.', 'In stock']);
  });
});

describe('a daily routine when the time zone changes', () => {
  afterEach(restoreTimeZone);
  // Each zone change at a time in UTC, January 2027.
  const moves = [
    ['west after its run', 'Asia/Seoul', 'America/New_York', Date.UTC(2027, 0, 2, 23)],
    ['west before its run', 'Asia/Seoul', 'America/New_York', Date.UTC(2027, 0, 2, 21, 30)],
    ['east after its run', 'America/New_York', 'Asia/Seoul', Date.UTC(2027, 0, 3, 21)],
    ['east past the local time of its run', 'America/New_York', 'Asia/Seoul', Date.UTC(2027, 0, 3, 1)],
  ] as const;
  it.each(moves.flatMap((m) => [[...m, '' as string] as const, [`${m[0]}, closed meanwhile`, m[1], m[2], m[3], 'closed'] as const, [`${m[0]}, from an older build`, m[1], m[2], m[3], 'older'] as const]))('%s: each day runs once, at the local time', async (_what, from, to, moved, closed) => {
    process.env.TZ = from;
    clock = new Date(2027, 0, 2, 12).getTime();
    const r = rig();
    const made = set(r, A, { schedule: { kind: 'daily', hour: 7, minute: 0 } });
    if (!made.ok) throw new Error(made.message);
    let store = r.store;
    const ran: string[] = [];
    for (; clock < Date.UTC(2027, 0, 5, 13); clock += 10 * MIN) {
      if (closed && clock >= moved - 90 * MIN && clock < moved) continue;
      if (clock === moved) {
        await store.flush();
        process.env.TZ = to;
        if (closed) {
          if (closed === 'older') {
            // It did not say which day a slot is for.
            const raw = JSON.parse(fs.readFileSync(routinesPath(dir), 'utf8')) as { routines: Array<{ dueDay?: string }> };
            expect(raw.routines[0].dueDay).toBeDefined();
            delete raw.routines[0].dueDay;
            fs.writeFileSync(routinesPath(dir), JSON.stringify(raw));
          }
          store = r.make();
          store.load();
        }
      }
      const n = r.wakes.length;
      store.tick();
      for (const w of r.wakes.slice(n)) {
        const due = new Date((w.reason as { dueAt: number }).dueAt);
        ran.push(`${due.getDate()} at ${due.getHours()}`);
      }
    }
    expect(ran).toEqual(['3 at 7', '4 at 7', '5 at 7']);
  });

  it('a slot kept by an older build in the same zone stays where it is, as far east and west as there are zones', async () => {
    fs.mkdirSync(path.dirname(routinesPath(dir)), { recursive: true });
    for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Pacific/Honolulu', 'Pacific/Auckland', 'UTC']) {
      process.env.TZ = zone;
      clock = new Date(2027, 0, 3, 8).getTime();
      fs.writeFileSync(routinesPath(dir), JSON.stringify({ version: 1, routines: [{ id: 'r-older0001', botId: A, workspaceId: 'ws-1', title: 'Look', prompt: 'Look.', schedule: { kind: 'daily', hour: 7, minute: 0 }, state: 'active', createdAt: 1, updatedAt: 1, nextDueAt: new Date(2027, 0, 4, 7).getTime() }] }));
      const store = rig().store;
      expect(store.tick(), zone).toEqual([]);
      expect(store.get('r-older0001')?.nextDueAt, zone).toBe(new Date(2027, 0, 4, 7).getTime());
    }
  });
});

describe('monthly routines', () => {
  type Monthly = Extract<RoutineSchedule, { kind: 'monthly' }>;
  const on = (day: number, hour = 9, minute = 0): Monthly => ({ kind: 'monthly', day, hour, minute });
  const at = (y: number, m: number, d: number, h = 9, min = 0): number => new Date(y, m - 1, d, h, min).getTime();
  const DAY = 24 * HOUR;

  it('parseSchedule: a day 1 to 31 and a time, no weekdays', () => {
    expect(parseSchedule({ kind: 'monthly', day: 1, hour: 9, minute: 0 })).toEqual(on(1));
    expect(parseSchedule({ kind: 'monthly', day: 31, hour: 0, minute: 59 })).toEqual(on(31, 0, 59));
    for (const bad of [{ day: 0 }, { day: 32 }, { day: 1.5 }, { day: 'last' }, {}, { day: 1, hour: 24 }, { day: 1, minute: 60 }, { day: 1, weekdays: [1] }]) {
      expect(typeof parseSchedule({ kind: 'monthly', hour: 9, minute: 0, ...bad }), JSON.stringify(bad)).toBe('string');
    }
    expect([on(1), on(30), on(31, 7, 5)].map(scheduleLabel)).toEqual(['monthly on day 1 at 09:00', 'monthly on day 30 (or the last day) at 09:00', 'monthly on the last day at 07:05']);
  });

  it('a day a month does not have is its last day, over a leap year and the end of a year', () => {
    const run = (day: number, from: number, n: number): string[] => {
      const out: string[] = [];
      for (let t = from; out.length < n;) {
        t = nextSlot(on(day), t);
        out.push(`${new Date(t).getMonth() + 1}/${new Date(t).getDate()}`);
      }
      return out;
    };
    expect(run(31, at(2026, 12, 1), 5)).toEqual(['12/31', '1/31', '2/28', '3/31', '4/30']);
    expect(run(30, at(2028, 1, 1), 3)).toEqual(['1/30', '2/29', '3/30']);
    expect(run(29, at(2027, 1, 30), 2)).toEqual(['2/28', '3/29']);
    expect(run(1, at(2026, 11, 1), 3)).toEqual(['12/1', '1/1', '2/1']);
  });

  it('runs once in each month whatever the clock does on the day, in any time zone', () => {
    for (const hour of [0, 1, 2, 3]) {
      for (let day = 1; day <= 31; day++) {
        const months: number[] = [];
        for (let t = at(2027, 1, 1) - DAY; months.length < 12;) {
          t = nextSlot(on(day, hour, 30), t);
          months.push(new Date(t).getMonth());
        }
        expect(months, `day ${day} at ${hour}:30`).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      }
    }
  });

  it('of missed months only the latest one counts', () => {
    expect(latestSlot(on(1), at(2027, 1, 1), at(2027, 3, 5))).toBe(at(2027, 3, 1));
    expect(latestSlot(on(31), at(2027, 1, 31), at(2027, 3, 5))).toBe(at(2027, 2, 28));
    expect(latestSlot(on(1), at(2027, 1, 1), at(2027, 1, 1))).toBe(at(2027, 1, 1));
  });

  it('a run set in another time zone is the same day\'s here', () => {
    for (const off of [-14, -9, 0, 9, 14]) expect(nearestMonthly(on(1), at(2027, 3, 1) + off * HOUR), String(off)).toBe(at(2027, 3, 1));
    expect(nearestMonthly(on(31), at(2027, 2, 28) + 13 * HOUR)).toBe(at(2027, 2, 28));
  });

  it('fires on its day, next a month on; up to 14 days late once, later only the missed card', () => {
    const r = rig();
    const made = set(r, A, { schedule: on(1) });
    if (!made.ok) throw new Error(made.message);
    const get = () => r.store.get(made.routine.id)!;
    expect(get().nextDueAt).toBe(at(2026, 11, 1));
    clock = at(2026, 11, 1);
    expect(r.store.tick()).toEqual([made.routine.id]);
    expect(get().nextDueAt).toBe(at(2026, 12, 1));
    // Two weeks off: once, with the day it was due.
    clock = at(2026, 12, 1) + MONTHLY_GRACE_MS;
    expect(r.store.tick()).toHaveLength(1);
    expect(r.store.tick()).toEqual([]);
    expect(r.wakes.at(-1)?.reason).toMatchObject({ kind: 'routine', dueAt: at(2026, 12, 1) });
    // Later than that: a card, no wake; the next month is as ever.
    const wakes = r.wakes.length;
    clock = at(2027, 1, 1) + MONTHLY_GRACE_MS + MIN;
    expect(r.store.tick()).toEqual([]);
    expect(r.wakes).toHaveLength(wakes);
    expect(r.cards.at(-1)).toMatchObject({ title: 'Routine missed: Check PRs', body: expect.stringContaining('It was due on 2027-01-01 at 09:00') });
    expect(get()).toMatchObject({ state: 'active', nextDueAt: at(2027, 2, 1) });
  });

  it('after three months off it runs for the latest month, or says that it missed it', () => {
    const r = rig();
    if (!set(r, A, { schedule: on(1) }).ok) throw new Error('set');
    clock = at(2027, 2, 10);
    expect(r.store.tick()).toHaveLength(1);
    expect(r.wakes.at(-1)?.reason).toMatchObject({ dueAt: at(2027, 2, 1) });
    expect(r.cards.filter((c) => c.title.startsWith('Routine missed'))).toHaveLength(0);
  });

  it('a bot that cannot run on the day does not lose the month: parked, or not there yet', () => {
    const r = rig();
    const made = set(r, A, { schedule: on(1) });
    if (!made.ok) throw new Error(made.message);
    // Parked over the slot (a usage limit, say), which pauses the routine.
    clock = at(2026, 11, 1, 8, 40);
    onBotLifecycle(r.store, A, 'parked');
    clock = at(2026, 11, 1, 10);
    expect(r.store.tick()).toEqual([]);
    onBotLifecycle(r.store, A, 'resumed');
    expect(r.store.tick()).toHaveLength(1);
    expect(r.wakes.at(-1)?.reason).toMatchObject({ dueAt: at(2026, 11, 1) });
    expect(r.store.get(made.routine.id)?.nextDueAt).toBe(at(2026, 12, 1));
    // Parked with the run still queued, which takes that back.
    onBotLifecycle(r.store, A, 'parked');
    clock += HOUR;
    onBotLifecycle(r.store, A, 'resumed');
    expect(r.store.tick()).toHaveLength(1);
    expect(r.wakes.at(-1)?.reason).toMatchObject({ dueAt: at(2026, 11, 1) });
    // It cannot run at the slot itself: it waits, looked at once a minute.
    r.bots[0].parked = { reason: 'error', at: 1 };
    clock = at(2026, 12, 1);
    expect(r.store.tick()).toEqual([]);
    r.bots[0].parked = undefined;
    clock += HOUR;
    expect(r.store.tick()).toHaveLength(1);
    // The owner's own pause is a pause: nothing is caught up.
    r.store.pause({ kind: 'owner' }, made.routine.id, true);
    clock = at(2027, 1, 2);
    r.store.pause({ kind: 'owner' }, made.routine.id, false);
    expect(r.store.get(made.routine.id)?.nextDueAt).toBe(at(2027, 2, 1));
  });

  it('a park keeps the slot: one nobody had looked at yet, one over a restart, and none twice in another time zone', async () => {
    const r = rig();
    const made = set(r, A, { schedule: on(1) });
    if (!made.ok) throw new Error(made.message);
    // Due while the computer slept, parked before the first look.
    clock = at(2026, 11, 1, 9, 1);
    onBotLifecycle(r.store, A, 'parked');
    await r.store.flush();
    const again = r.make();
    again.load();
    clock = at(2026, 11, 1, 10);
    onBotLifecycle(again, A, 'resumed');
    expect(again.tick()).toHaveLength(1);
    expect(again.get(made.routine.id)?.nextDueAt).toBe(at(2026, 12, 1));
    // It ran, and the computer is 17 hours further west: November comes again there.
    r.queued.at(-1)!.state = 'done';
    clock = at(2026, 11, 1, 8);
    onBotLifecycle(again, A, 'parked');
    onBotLifecycle(again, A, 'resumed');
    expect(again.get(made.routine.id)?.nextDueAt).toBe(at(2026, 12, 1));
  });

  describe.each([['', false], [', with a quit in between', true]])('a park that takes back a waiting run%s', (_when, quit) => {
    const begin = () => {
      const r = rig();
      const made = set(r, A, { schedule: on(1) });
      if (!made.ok) throw new Error(made.message);
      const { id } = made.routine;
      let store = r.store;
      const between = async () => {
        if (!quit) return;
        await store.flush();
        store = r.make();
        store.load();
      };
      const park = () => { onBotLifecycle(store, A, 'parked'); onBotLifecycle(store, A, 'resumed'); };
      return { ...r, id, between, park, now: () => store, next: () => store.get(id)?.nextDueAt, due: () => (r.wakes.at(-1)?.reason as { dueAt: number }).dueAt, end: () => { r.queued.at(-1)!.state = 'done'; } };
    };
    const slot = at(2026, 11, 1);
    const later = at(2026, 12, 1);

    it('one the owner started, in a month that ran: the month stays as it was', async () => {
      const r = begin();
      clock = slot;
      expect(r.now().tick()).toHaveLength(1);
      r.end();
      // Also on the day itself.
      for (const when of [slot + HOUR, at(2026, 11, 15)]) {
        clock = when;
        expect(r.now().runNow(A, r.id).ok).toBe(true);
        await r.between();
        r.park();
        expect(r.now().tick()).toEqual([]);
        expect(r.next()).toBe(later);
      }
    });

    it('the month\'s own: it comes back, also when the owner had started one before it, or in another time zone', async () => {
      const r = begin();
      clock = slot - 30 * MIN;
      expect(r.now().runNow(A, r.id).ok).toBe(true);
      clock = slot;
      expect(r.now().tick()).toHaveLength(1);
      await r.between();
      r.park();
      expect(r.next()).toBe(slot);
      expect(r.now().tick()).toHaveLength(1);
      expect([r.due(), r.next()]).toEqual([slot, later]);
      // It was queued 14 hours east of here.
      (r.queued.at(-1)!.reason as { dueAt: number }).dueAt -= 14 * HOUR;
      await r.between();
      r.park();
      expect(r.next()).toBe(slot);
    });

    it('one the owner started for a month whose own could not start: that month comes back, once', async () => {
      const r = begin();
      clock = slot;
      expect(r.now().tick()).toHaveLength(1);
      clock += 25 * HOUR;
      r.queued.at(-1)!.state = 'dropped';
      r.now().couldNotStart({ ...r.queued.at(-1)!, workspaceId: 'ws-1', attempts: 0, dropped: { code: 'expired' } } as never);
      await r.between();
      expect(r.now().runNow(A, r.id).ok).toBe(true);
      expect(r.due()).toBe(slot);
      await r.between();
      r.park();
      expect(r.now().tick()).toHaveLength(1);
      expect([r.due(), r.next()]).toEqual([slot, later]);
      r.end();
      clock += HOUR;
      expect(r.now().runNow(A, r.id).ok).toBe(true);
      expect(r.due()).toBe(clock);
      await r.between();
      r.park();
      expect(r.next()).toBe(later);
    });
  });

  it('a slot that waits for its bot does not keep the timer busy, and is missed in the end', () => {
    const r = rig();
    if (!set(r, A, { schedule: on(1) }).ok) throw new Error('set');
    r.bots[0].enabled = false;
    clock = at(2026, 11, 1);
    r.store.start();
    r.store.tick();
    expect(r.timers.at(-1)?.ms).toBe(MIN);
    clock += MONTHLY_GRACE_MS + MIN;
    r.store.tick();
    expect(r.cards.at(-1)?.title).toBe('Routine missed: Check PRs');
  });

  it('a time zone that changes while it runs: the next look puts the slot at the local time, and the month runs once', () => {
    try {
      process.env.TZ = 'Asia/Seoul';
      clock = at(2026, 10, 20);
      const r = rig();
      const made = set(r, A, { schedule: on(1) });
      if (!made.ok) throw new Error(made.message);
      const next = () => r.store.get(made.routine.id)?.nextDueAt;
      r.store.start();
      expect(next()).toBe(Date.UTC(2026, 10, 1, 0));
      process.env.TZ = 'America/New_York';
      // The timer itself looks, within a minute.
      const timer = r.timers.at(-1)!;
      expect(timer.ms).toBeLessThanOrEqual(MIN);
      clock += timer.ms;
      timer.fn();
      expect(next()).toBe(Date.UTC(2026, 10, 1, 14));
      clock = next()!;
      expect(r.store.tick()).toHaveLength(1);
      // Back east after it ran: November is not due again.
      process.env.TZ = 'Asia/Seoul';
      clock += MIN;
      expect(r.store.tick()).toEqual([]);
      expect(next()).toBe(Date.UTC(2026, 11, 1, 0));
      expect(r.wakes).toHaveLength(1);
    } finally {
      restoreTimeZone();
    }
  });

  it('moved to another time zone: no month runs twice, and a run to come is at the local time', async () => {
    const r = rig();
    const made = set(r, A, { schedule: on(1) });
    if (!made.ok) throw new Error(made.message);
    await r.store.flush();
    const file = routinesMorePath(dir);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { routines: Array<Record<string, unknown>> };
    // As a wmux 14 hours east had written it.
    raw.routines[0].nextDueAt = at(2026, 11, 1) - 14 * HOUR;
    fs.writeFileSync(file, JSON.stringify(raw));
    const again = r.make();
    again.load();
    expect(again.get(made.routine.id)?.nextDueAt).toBe(at(2026, 11, 1));
    // That one fired before the move: the next is December's.
    clock = at(2026, 11, 1) - 13 * HOUR;
    fs.writeFileSync(file, JSON.stringify(raw));
    const fired = r.make();
    fired.load();
    expect(fired.tick()).toHaveLength(1);
    expect(fired.get(made.routine.id)?.nextDueAt).toBe(at(2026, 12, 1));
  });
});

describe('an older wmux', () => {
  const monthly: RoutineSchedule = { kind: 'monthly', day: 1, hour: 9, minute: 0 };
  const read = (file: string): Array<Record<string, unknown>> => (JSON.parse(fs.readFileSync(file, 'utf8')) as { routines: Array<Record<string, unknown>> }).routines;
  const kinds = (file: string) => read(file).map((x) => (x.schedule as { kind: string }).kind);
  const put = (file: string, routines: unknown[], version = 1) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version, routines }));
  };
  const row = (id: string, schedule: unknown, over: Record<string, unknown> = {}) => ({ id, botId: A, workspaceId: 'ws-1', title: id, prompt: 'p', schedule, state: 'active', createdAt: 1, updatedAt: 1, ...over });
  /** 4.21.0: it skips a kind it does not know, and writes what it has read. */
  const older = (edit: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>> = (x) => x) => {
    const known = ['interval', 'daily', 'once', 'files'];
    put(routinesPath(dir), edit(read(routinesPath(dir)).filter((x) => known.includes((x.schedule as { kind: string }).kind))));
  };

  it('finds no kind it does not know in its file, and a monthly routine is there again after it', async () => {
    const r = rig();
    set(r);
    const made = set(r, A, { schedule: monthly, title: 'Rent' });
    if (!made.ok) throw new Error(made.message);
    await r.store.flush();
    expect(kinds(routinesPath(dir))).toEqual(['interval']);
    expect(kinds(routinesMorePath(dir))).toEqual(['monthly']);
    older((rows) => rows.map((x) => ({ ...x, title: 'Changed there' })));
    const again = r.make();
    again.load();
    expect(again.list().map((x) => x.title)).toEqual(['Changed there', 'Rent']);
    expect(again.get(made.routine.id)).toMatchObject({ schedule: monthly, state: 'active' });
  });

  it('no second file before there is something for it', async () => {
    const r = rig();
    set(r);
    await r.store.flush();
    expect(fs.existsSync(routinesMorePath(dir))).toBe(false);
  });

  it('a routine that changes between the files is in one of them at every moment, and the newer one counts', async () => {
    const r = rig();
    const made = set(r);
    if (!made.ok) throw new Error(made.message);
    await r.store.flush();
    const before = read(routinesPath(dir));
    clock += MIN;
    expect(set(r, A, { routineId: made.routine.id, schedule: monthly }).ok).toBe(true);
    await r.store.flush();
    expect([kinds(routinesMorePath(dir)), read(routinesPath(dir))]).toEqual([['monthly'], []]);
    // Ended between the two writes: both files have it.
    put(routinesPath(dir), before);
    const again = r.make();
    again.load();
    expect(again.list().map((x) => x.schedule)).toEqual([monthly]);
    await again.flush();
    expect(read(routinesPath(dir))).toEqual([]);
    // And back.
    expect(again.set({ botId: A, workspaceId: 'ws-1' }, { routineId: made.routine.id, title: 'x', prompt: 'y', schedule: hourly }).ok).toBe(true);
    await again.flush();
    expect([kinds(routinesPath(dir)), read(routinesMorePath(dir))]).toEqual([['interval'], []]);
  });

  it('two changes in one moment: the one that moved it still counts', async () => {
    const r = rig();
    const made = set(r);
    if (!made.ok) throw new Error(made.message);
    await r.store.flush();
    const before = read(routinesPath(dir));
    set(r, A, { routineId: made.routine.id, schedule: monthly });
    set(r, A, { routineId: made.routine.id, schedule: monthly, title: 'Rent' });
    r.store.pause({ kind: 'owner' }, made.routine.id, true);
    await r.store.flush();
    put(routinesPath(dir), before);
    const again = r.make();
    again.load();
    expect(again.list()).toMatchObject([{ title: 'Rent', schedule: monthly, state: 'paused' }]);
  });

  it('while the new place cannot be written, the old one keeps the routine', async () => {
    const r = rig();
    const made = set(r);
    if (!made.ok) throw new Error(made.message);
    await r.store.flush();
    (r.store as unknown as { morePersister: { schedule: () => Promise<void> } }).morePersister.schedule = () => Promise.reject(new Error('no space'));
    clock += MIN;
    set(r, A, { routineId: made.routine.id, schedule: monthly });
    await expect(r.store.flush()).rejects.toThrow('no space');
    expect(read(routinesPath(dir)).map((x) => x.id)).toEqual([made.routine.id]);
  });

  it('a kind of a newer wmux is kept as it stands in either file, counted, and goes with its bot', async () => {
    const mail = row('r-newer0001', { kind: 'mail', from: ['a@b.c'] }, { extra: { deep: [1] } });
    const odd = row('r-newer0002', { kind: 'moon', phase: 'full' }, { botId: B });
    put(routinesPath(dir), [row('r-known0001', hourly), mail]);
    put(routinesMorePath(dir), [odd, row('r-known0002', monthly)]);
    const r = rig();
    expect(r.store.list().map((x) => x.id)).toEqual(['r-known0001', 'r-known0002']);
    expect([r.store.newer(), r.store.newer(A)]).toEqual([2, 1]);
    set(r);
    await r.store.flush();
    expect(read(routinesPath(dir)).find((x) => x.id === mail.id)).toEqual(mail);
    expect(read(routinesMorePath(dir)).find((x) => x.id === odd.id)).toEqual(odd);
    expect(r.store.removeBot(B)).toBe(1);
    await r.store.flush();
    expect(read(routinesMorePath(dir)).map((x) => x.id)).toEqual(['r-known0002']);
  });

  it('a second file it cannot read is left alone: the others run, and no monthly one is set', async () => {
    put(routinesPath(dir), [row('r-known0001', hourly)]);
    put(routinesMorePath(dir), [row('r-known0002', monthly)], 2);
    const before = fs.readFileSync(routinesMorePath(dir), 'utf8');
    const r = rig();
    expect(r.store.list().map((x) => x.id)).toEqual(['r-known0001']);
    expect(r.store.unread()).toBe(true);
    expect(set(r, A, { schedule: monthly })).toMatchObject({ ok: false, code: 'not_started' });
    expect(set(r).ok).toBe(true);
    await r.store.flush();
    expect(fs.readFileSync(routinesMorePath(dir), 'utf8')).toBe(before);
  });

  it('one whose bot was deleted there goes once the bots are known', async () => {
    put(routinesMorePath(dir), [row('r-known0002', monthly, { botId: 'bot-0000000z' })]);
    const r = rig();
    r.store.tick();
    expect(r.store.list()).toEqual([]);
  });
});
