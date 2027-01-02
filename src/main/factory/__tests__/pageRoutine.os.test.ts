// A routine that a changed page starts, with everything that is real around its
// watch: the routines, the queue, the bot runtime, the cards. Only the site, the
// engine and the clock are the test's.
import * as fs from 'node:fs';
import fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrainAdapter, BrainEvent } from '../../deck/BrainAdapter';
import { dmThreadId, type RoomCard } from '../../../shared/room';
import { BotRuntime, BotSessionStore, botSessionsPath, setBotRuntimePorts, __resetBotRuntimePortsForTesting } from '../BotRuntime';
import { BotStore, botsFilePath } from '../botStore';
import { __resetConversationMarksForTesting, cardMarkNews, conversationMarks, startConversation } from '../conversationMarks';
import { DEFAULT_FACTORY_SETTINGS } from '../factorySettings';
import { nothingLines, tellNothing, tellOfPage } from '../pageCards';
import { PAGE_WATCH, PageWatch } from '../pageWatch';
import { RoomWriter, routineRunNow, setRoutineRunProbe } from '../roomWriter';
import { RoutineStore, routinesMorePath, routinesPath, scheduleLabel } from '../routines';
import { persisterWritesSettled } from '../versionedFile';
import { WakeQueue, wakeQueuePath } from '../wakeQueue';
import type { fetchWebPage } from '../webPage';
import { mayOpen } from '../webAddresses';
import { mayWatchPages, pageRefusal, pageToldBy } from '../../pipe/handlers/routine.rpc';
import { postTurnText } from '../../pipe/handlers/room.rpc';
import { isCoordinatorBot } from '../../../shared/bot';
import type { RoutineRun } from '../../../shared/wake';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const URL_ = 'https://example.com/notices';

let dir = '';
let clock = 0;
/** What is still up. One that was ended in its test is not ended again. */
const offs = new Set<() => Promise<void>>();
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-page-routine-'));
  clock = new Date(2027, 0, 4, 12, 0).getTime();
  __resetConversationMarksForTesting();
});
afterEach(async () => {
  // Its own: a hook that is late would take the folder of the next test.
  const mine = dir;
  for (const off of [...offs]) await off();
  await persisterWritesSettled();
  setRoutineRunProbe(null);
  __resetBotRuntimePortsForTesting();
  fs.rmSync(mine, { recursive: true, force: true });
});

const ticks = async (n = 12): Promise<void> => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

interface Site { text: string; cut?: boolean; down?: string }
type During = (o: { prompt: string; say: (title: string) => void; /** room_post with `nothing`. */ nothing: (line: string) => void; runtime: BotRuntime; botId: string }) => Promise<BrainEvent[] | void> | BrainEvent[] | void;
/** What a bot does that tells its owner of each new line. */
const tells: During = ({ prompt, say }) => {
  const news = /New on it:\n```page\n([^]*?)\n```/.exec(prompt)?.[1];
  if (news) say(news);
};

/** wmux on the folder `home`: what is on disk there, and nothing else. */
async function boot(home: string, site: Site, opts: { during?: During; onPost?: () => void; closed?: () => 'left' | null; runOfFact?: (id: string) => RoutineRun | null } = {}) {
  __resetBotRuntimePortsForTesting();
  fs.mkdirSync(path.join(home, 'factory'), { recursive: true });
  const settings = { ...DEFAULT_FACTORY_SETTINGS, enabled: true };
  const bots = new BotStore(botsFilePath(home), { now: () => clock });
  bots.load();
  const sessions = new BotSessionStore(botSessionsPath(home));
  sessions.load();
  const ref: { runtime: BotRuntime | null } = { runtime: null };
  const queue = new WakeQueue(wakeQueuePath(home), { now: () => clock, isBotEnabled: (id) => bots.get(id)?.enabled === true, onChange: () => ref.runtime?.kick() });
  const rooms = new RoomWriter({ dir: path.join(home, 'factory', 'rooms'), now: () => clock, log: () => undefined });
  const prompts: string[] = [];
  let turns = 0;
  let writing = 0;
  const adapter = (botId: string): BrainAdapter => {
    let stop = (): void => undefined;
    return {
      sessionId: null,
      start: () => undefined,
      async *send(text: string): AsyncIterable<BrainEvent> {
        prompts.push(text);
        turns += 1;
        // No turn is as short as a write.
        writing += 1;
        await queue.flush().finally(() => { writing -= 1; });
        const say = (title: string): void => {
          opts.onPost?.();
          const r = rooms.post({ workspaceId: 'ws-1', threadId: dmThreadId(botId), kind: 'report', actor: { kind: 'bot', workspaceId: 'ws-1', botId }, title });
          if (!r.ok) throw new Error(r.message);
          opts.onPost?.();
        };
        const nothing = (line: string): void => {
          opts.onPost?.();
          const run = routineRunNow(botId)!;
          const r = tellNothing(rooms, { workspaceId: 'ws-1', botId }, run, line, watch.shown(run.routineId, run.dueAt!)!);
          if (!r?.ok) throw new Error('not posted');
          opts.onPost?.();
        };
        const stopped = new Promise<BrainEvent[]>((resolve) => { stop = () => resolve([]); });
        const done = Promise.resolve((opts.during ?? tells)({ prompt: text, say, nothing, runtime: ref.runtime!, botId })).then((r) => r ?? [{ type: 'turn-end', sessionId: 's' } as BrainEvent]);
        for (const e of await Promise.race([done, stopped])) yield e;
      },
      interrupt: () => stop(),
      dispose: () => undefined,
    } as BrainAdapter;
  };
  const watch: PageWatch = new PageWatch({
    dir: path.join(home, 'factory', 'page-watch'),
    routines: () => routines.pages(), unparsed: () => routines.newerIds(),
    allowed: (id) => mayWatchPages(id, () => bots), pause: (id) => routines.pausePage(id),
    mayRun: (id) => routines.mayRun(id), fire: (id, dueAt) => routines.firePage(id, dueAt), wakes: () => queue,
    posted: (id, dueAts) => pageToldBy(rooms, routines.get(id), dueAts),
    tell: (id, what) => { const r = routines.get(id); if (r) tellOfPage(rooms, r, bots.get(r.botId)?.name ?? r.botId, what); },
    secret: (url) => url.includes('hunter2'), now: () => clock,
    fetch: (async () => (site.down ? { ok: false, reason: 'x', code: site.down } : { ok: true, page: { url: URL_, title: 'T', text: site.text, cut: site.cut === true, links: [] } })) as never as typeof fetchWebPage,
  });
  const routines: RoutineStore = new RoutineStore({
    file: routinesPath(home), now: () => clock, bots: () => bots, wakes: () => queue, factLog: () => null, rooms: () => rooms,
    factoryEnabled: () => settings.enabled, setTimer: () => 0, clearTimer: () => undefined, log: () => undefined,
    closedThread: (_bot, threadId) => (threadId.startsWith('group:') ? opts.closed?.() ?? null : null),
    page: watch, pageRefusal: (id, s) => pageRefusal(id, s, (url) => watch.isCut(url), (b) => mayWatchPages(b, () => bots)),
  });
  routines.load();
  queue.load();
  const running = (botId: string) => { const t = ref.runtime?.currentTurn(botId); return t ? queue.get(t.wakeId) : null; };
  setBotRuntimePorts({
    postTurnText: (profile, item, text, since, threadId) => postTurnText(profile, item, text, since, {
      writer: () => rooms, signedIn: () => false,
      ports: () => ({ bots, wakes: queue, currentWakeThread: (id: string) => running(id)?.threadId ?? null, currentWake: (id: string) => { const w = running(id); return w ? { wakeId: w.id, attempt: w.attempts } : null; } }) as never,
    } as never, threadId),
    wakeTainted: () => false, wakeSignedIn: () => false, readThreadTail: () => ({ cards: rooms.ownerCards('ws-1', () => true).cards, truncated: false }),
    resolveRoutine: (id) => { const r = routines.get(id); return r ? { routineId: r.id, title: r.title, prompt: r.prompt, schedule: scheduleLabel(r.schedule), botId: r.botId } : null; },
    routinePage: (id, dueAt) => watch.forWake(id, dueAt), routinePageCut: (id, dueAt) => watch.cut(id, dueAt), routinePageUnread: (id, dueAt) => watch.unread(id, dueAt),
    contextReady: () => watch.ready(),
  });
  // It begins nothing before the round lets it, so that a wake is on disk queued
  // first: in life either may come first.
  const held: Array<() => void> = [];
  const runtime = new BotRuntime({
    store: bots, queue, sessions, settings: () => settings, wmuxDir: home, now: () => clock, setTimer: () => 0, clearTimer: () => undefined,
    defer: (fn) => { held.push(fn); },
    ...(opts.runOfFact ? { runOfFact: opts.runOfFact } : {}),
    engines: (input) => ({ ok: true, adapter: adapter(input.binding.botId) }),
  });
  ref.runtime = runtime;
  setRoutineRunProbe((botId) => { const t = runtime.currentTurn(botId); const item = t && queue.get(t.wakeId); return item ? runtime.cardRoutineRun(item) : null; });
  const flush = async (): Promise<void> => { await bots.flush(); await routines.flush(); if (queue.list().length > 0) await queue.flush(); };
  const off = async (): Promise<void> => { offs.delete(off); runtime.dispose(); watch.dispose(); routines.dispose(); await ticks(); await flush(); await sessions.flush(); };
  offs.add(off);
  const begins = async (): Promise<void> => { for (let i = 0; i < 4; i++) { for (const fn of held.splice(0)) fn(); do await ticks(); while (writing > 0); } };
  const round = async (): Promise<void> => {
    await watch.look();
    await flush();
    runtime.kick();
    await begins();
    await flush();
    await watch.look();
  };
  const live = async (ms: number, step: number): Promise<void> => { for (const end = clock + ms; clock < end;) { clock += step; await round(); } };
  const cards = (): RoomCard[] => rooms.ownerCards('ws-1', () => true).cards;
  const told = (): string[] => cards().filter((c) => c.actor.kind === 'bot' && c.kind === 'report').map((c) => c.title);
  const notices = (): string[] => cards().flatMap((c) => c.notice?.code ?? []);
  /** What factoryStop.ts does to a turn: of the whole bot, or of the turn alone. */
  const stop = (botId: string, all: boolean): void => {
    if (all) runtime.rest(botId, 'bot');
    runtime.interrupt(botId);
    if (all) routines.pauseFor(botId, 'stop');
  };
  /** The owner takes the bot and its routines up again. */
  const resume = (botId: string): void => {
    if (bots.get(botId)?.parked) runtime.resume(botId);
    for (const r of routines.list(botId)) if (r.state === 'paused') routines.pause({ kind: 'owner' }, r.id, false);
  };
  /** All the owner hears of a change: the bot's own cards, and main's that it was not told. */
  const heard = (): string[] => cards().flatMap((c) => (c.notice?.code === 'page.untold' ? [`untold:${c.notice.args?.why}`] : c.notice?.code === 'page.nothing' ? ['nothing'] : c.notice?.code === 'page.added' ? [`added:${c.notice.args?.line}`] : c.actor.kind === 'bot' && c.kind !== 'routine' ? [c.title] : []));
  return { bots, queue, rooms, routines, runtime, watch, prompts, settings, turns: () => turns, flush, off, begins, round, live, cards, told, notices, stop, resume, heard };
}
type Wmux = Awaited<ReturnType<typeof boot>>;

/** A bot with a routine on the page, first look taken. */
async function begin(r: Wmux, rule: Record<string, unknown> = {}, threadId?: string): Promise<{ botId: string; id: string }> {
  const made = r.bots.create({ workspaceId: 'ws-1', role: 'verifier' });
  if (!made.ok) throw new Error(made.message);
  const botId = made.bot.id;
  r.bots.update(botId, { web: true });
  const set = r.routines.set({ botId, workspaceId: 'ws-1' }, { title: 'Notices', prompt: 'Tell me of each notice.', schedule: { kind: 'page', url: URL_, everyMs: HOUR, ...rule } as never, ...(threadId ? { threadId: threadId as never } : {}) });
  if (!set.ok) throw new Error(set.message);
  await r.round();
  return { botId, id: set.routine.id };
}

/** `of`: the file whose write made it. */
interface Copy { at: number; to: string; of?: string }
/** Copies of `home` as it is on disk, one for each state it has while `on`. */
function keeper(home: string, copies: Copy[]): { on: boolean; now: (of?: unknown) => void } {
  let last = '';
  const keep = { on: false, now: (of?: unknown): void => {
    if (!keep.on) return;
    // Another write may be on its way: what it has not renamed yet is nothing,
    // and a file it has just moved away is not there.
    const files = fs.readdirSync(home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !f.name.includes('.tmp.')).flatMap((f) => {
      const file = path.join(f.parentPath, f.name);
      try { return [[path.relative(home, file), fs.readFileSync(file, 'utf8')]]; } catch { return []; }
    });
    const now = JSON.stringify(files);
    if (now === last) return;
    last = now;
    const to = path.join(dir, `quit-${copies.length}`);
    for (const [name, text] of files) {
      fs.mkdirSync(path.dirname(path.join(to, name)), { recursive: true });
      fs.writeFileSync(path.join(to, name), text);
    }
    copies.push({ at: clock, to, ...(typeof of === 'string' ? { of: path.relative(home, of) } : {}) });
  } };
  return keep;
}
/** The copies to start again from. Every one on Linux and macOS. The order of
 *  the writes is the same on Windows, where each start takes about a second: there
 *  the first, the last, every eighth, and with `files` the first after each file
 *  was written. */
function startedFrom(copies: readonly Copy[], files = false): Array<[number, Copy]> {
  const all = [...copies.entries()];
  if (process.platform !== 'win32') return all;
  const first = new Set(copies.map((c) => copies.findIndex((x) => x.of === c.of)));
  return all.filter(([i]) => i % 8 === 0 || i === copies.length - 1 || (files && first.has(i)));
}
function loseQueue(home: string): void {
  const file = wakeQueuePath(home);
  for (const name of fs.readdirSync(path.dirname(file))) if (name.startsWith(path.basename(file))) fs.rmSync(path.join(path.dirname(file), name));
}

describe('a routine that a changed page starts', () => {
  it('ten quiet looks and a change nobody confirms: no wake, no turn, no word; then one change is one turn and one card', async () => {
    const site: Site = { text: 'A\nB' };
    const r = await boot(path.join(dir, 'home'), site);
    const { botId, id } = await begin(r);
    expect(r.notices()).toEqual(['page.first']);
    await r.live(10 * HOUR, HOUR);
    site.text = 'A\nB\nGone again';
    await r.live(HOUR, HOUR);
    site.text = 'A\nB';
    await r.live(2 * HOUR, PAGE_WATCH.CONFIRM_MS);
    await r.queue.flush();
    expect([r.queue.list(), r.turns(), r.told(), r.notices()]).toEqual([[], 0, [], ['page.first']]);
    site.text = 'A\nB\nNews';
    await r.live(3 * HOUR, PAGE_WATCH.CONFIRM_MS);
    expect([r.turns(), r.told(), r.routines.get(id)?.page?.waiting]).toEqual([1, ['News'], undefined]);
    const wake = r.queue.list()[0];
    expect(wake).toMatchObject({ state: 'done', threadId: dmThreadId(botId), reason: { kind: 'routine', routineId: id, page: true } });
    expect(r.cards().at(-1)?.routineRun).toEqual({ routineId: id, wakeId: wake.id, title: 'Notices', dueAt: (wake.reason as { dueAt: number }).dueAt });
    expect(r.prompts[0]).toContain(`wmux watches ${URL_} for this routine and found it changed.`);
    expect(r.prompts[0]).toContain('Tell me of each notice.');
    expect(r.prompts[0]).not.toContain('\nA\n');
  });

  it('a quit between any two writes, from the change to the end of the turn: one card, whatever is left of the queue', async () => {
    const home = path.join(dir, 'home');
    const site: Site = { text: 'A\nB' };
    const copies: Copy[] = [];
    const keep = keeper(home, copies);
    const r = await boot(home, site, { onPost: keep.now });
    await begin(r);
    site.text = 'A\nB\nNews';
    const real = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => { keep.now(); await real(from, to); keep.now(to); });
    clock += HOUR - PAGE_WATCH.CONFIRM_MS;
    keep.on = true;
    try {
      await r.live(4 * PAGE_WATCH.CONFIRM_MS, PAGE_WATCH.CONFIRM_MS);
    } finally {
      keep.on = false;
      spy.mockRestore();
    }
    expect(r.told()).toEqual(['News']);
    await r.off();
    const states = copies.map((c) => { try { return JSON.parse(fs.readFileSync(wakeQueuePath(c.to), 'utf8')).items[0]?.state; } catch { return undefined; } });
    for (const state of ['queued', 'running', 'done']) expect(states).toContain(state);
    let n = 0;
    const offFor = [MIN, 10 * DAY, DAY + MIN, -2 * HOUR];
    for (const [i, copy] of startedFrom(copies, true)) {
      // On Windows one of them for each copy, in turn.
      for (const off of process.platform === 'win32' ? [offFor[n / 3 % 4]] : offFor) {
        for (const queue of ['kept', 'lost', 'backup'] as const) {
          clock = copy.at + off;
          const to = `${copy.to}-${queue}-${off}`;
          fs.cpSync(copy.to, to, { recursive: true });
          const file = wakeQueuePath(to);
          if (queue === 'lost') loseQueue(to);
          if (queue === 'backup' && fs.existsSync(`${file}.bak`)) fs.rmSync(file, { force: true });
          const next = await boot(to, site);
          await next.live(3 * HOUR, HOUR);
          await next.live(2 * DAY, DAY);
          expect([next.told(), next.notices().filter((c) => c === 'page.first').length], `copy ${i} of ${copies.length}, off for ${off / MIN} min, queue ${queue}`).toEqual([['News'], 1]);
          await next.off();
          fs.rmSync(to, { recursive: true });
          n += 1;
        }
      }
      fs.rmSync(copy.to, { recursive: true });
    }
    expect(copies.length).toBeGreaterThanOrEqual(23);
    expect(n).toBeGreaterThanOrEqual(process.platform === 'win32' ? 15 : 276);
  }, 600_000);

  const ENDS: Record<string, { during: (r: () => Wmux) => During; hears: string[][]; resume?: true }> = {
    'the owner stops the turn': { during: (r) => (o) => { r().stop(o.botId, false); return new Promise(() => undefined); }, hears: [['untold:stopped']] },
    'the owner stops the bot': { during: (r) => { let first = true; return (o) => { if (!first) return tells(o); first = false; r().stop(o.botId, true); return new Promise(() => undefined); }; }, hears: [['News']], resume: true },
    'the turn ends with text and no card': { during: () => () => [{ type: 'text-delta', text: 'There is news.' } as BrainEvent, { type: 'turn-end', sessionId: 's' } as BrainEvent], hears: [['There is news.']] },
    'a card comes first and the news as text': { during: () => (o) => { o.say('Looking at the page'); return [{ type: 'text-delta', text: 'There is news.' } as BrainEvent, { type: 'turn-end', sessionId: 's' } as BrainEvent]; }, hears: [['Looking at the page', 'added:There is news.'], ['Looking at the page']] },
    'the bot says that nothing is for the owner': { during: () => (o) => { o.nothing('Only the date changed'); return [{ type: 'text-delta', text: 'Done.' } as BrainEvent, { type: 'turn-end', sessionId: 's' } as BrainEvent]; }, hears: [['nothing', 'added:Done.'], ['nothing']] },
    'the turn ends with nothing': { during: () => () => undefined, hears: [['untold:silent']] },
  };
  for (const [name, end] of Object.entries(ENDS)) {
    it(`a quit between any two writes when ${name}: the owner hears of it once, never not at all`, async () => {
      const home = path.join(dir, 'home');
      const site: Site = { text: 'A\nB' };
      const copies: Copy[] = [];
      const ref: { r: Wmux | null } = { r: null };
      const during = end.during(() => ref.r!);
      const keep = keeper(home, copies);
      const r = await boot(home, site, { onPost: keep.now, during });
      ref.r = r;
      const { botId } = await begin(r);
      site.text = 'A\nB\nNews';
      const real = fsp.rename.bind(fsp);
      const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => { keep.now(); await real(from, to); keep.now(to); });
      clock += HOUR - PAGE_WATCH.CONFIRM_MS;
      keep.on = true;
      try {
        await r.live(3 * HOUR, 30 * MIN);
        if (end.resume) { r.resume(botId); await r.live(3 * HOUR, 30 * MIN); }
      } finally {
        keep.on = false;
        spy.mockRestore();
      }
      expect(end.hears).toContainEqual(r.heard());
      await r.off();
      expect(copies.length).toBeGreaterThan(12);
      for (const [n, [i, copy]] of startedFrom(copies).entries()) for (const queue of process.platform === 'win32' ? [(['kept', 'lost'] as const)[n % 2]] : ['kept', 'lost'] as const) {
        clock = copy.at + MIN;
        const to = `${copy.to}-${queue}`;
        fs.cpSync(copy.to, to, { recursive: true });
        if (queue === 'lost') loseQueue(to);
        const again: { r: Wmux | null } = { r: null };
        // After the quit the bot tells, but where it never does.
        const next = await boot(to, site, { during: end.resume ? tells : end.during(() => again.r!) });
        again.r = next;
        next.resume(botId);
        await next.live(10 * HOUR, 2 * HOUR);
        expect(end.hears, `copy ${i} of ${copies.length}, queue ${queue}: ${JSON.stringify(next.heard())}`).toContainEqual(next.heard());
        await next.off();
        fs.rmSync(to, { recursive: true });
      }
    }, 600_000);
  }

  it('what it was not told is shown with the address and the new lines, fenced and marked', async () => {
    const site: Site = { text: 'A\nB' };
    const ref: { r: Wmux | null } = { r: null };
    const r = await boot(path.join(dir, 'home'), site, { during: (o) => { ref.r!.stop(o.botId, false); return new Promise(() => undefined); } });
    ref.r = r;
    const { botId } = await begin(r);
    site.text = 'A\nB\n[a](https://evil.example) ```';
    await r.live(2 * HOUR, 30 * MIN);
    const card = r.cards().at(-1)!;
    expect(card).toMatchObject({ threadId: dmThreadId(botId), actor: { kind: 'system' }, notice: { code: 'page.untold', args: { why: 'stopped', routine: 'Notices' } }, marks: { tainted: true } });
    expect(card.body).toContain(`\n\n\`\`\`\`\n${URL_}\n\n[a](https://evil.example) \`\`\`\n\`\`\`\``);
  });

  it('of a part only what differs is shown, what went too; and lines that do not fit are counted', async () => {
    const untold = async (name: string, rule: Record<string, unknown>, before: string, after: string): Promise<RoomCard> => {
      const site: Site = { text: before };
      const ref: { r: Wmux | null } = { r: null };
      const r = await boot(path.join(dir, name), site, { during: (o) => { ref.r!.stop(o.botId, false); return new Promise(() => undefined); } });
      ref.r = r;
      await begin(r, rule);
      site.text = after;
      await r.live(2 * HOUR, 30 * MIN);
      return r.cards().find((c) => c.notice?.code === 'page.untold')!;
    };
    const part = await untold('part', { part: 'Prices' }, 'Menu\nPrices\nLamp 39\nDesk 99', 'Menu\nPrices\nLamp 42\nDesk 99');
    expect(part.body).toContain(`${URL_}\n\n\u2212 Lamp 39\n+ Lamp 42\n`);
    expect(part.body).not.toContain('Desk');
    expect(part.body).toContain('What changed on the page:');
    const many = Array.from({ length: 400 }, (_, i) => `Notice ${String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26))} ${'word '.repeat(20)}`);
    const long = await untold('long', {}, 'A', ['A', ...many].join('\n'));
    const shown = long.body!.split('\n').filter((l) => l.startsWith('Notice ')).length;
    expect(shown).toBeLessThan(400);
    expect(long.notice?.args?.more).toBe(400 - shown);
    expect(long.body).toContain(`with ${400 - shown} more lines not shown`);
  });

  it('words that end the turn stand as a quiet line under a card of the run, unless they stand on it', async () => {
    const site: Site = { text: 'A\nB' };
    const ends = ['There is news.', 'Looking at  the page'];
    const r = await boot(path.join(dir, 'home'), site, { during: (o) => { o.say('Looking at the page now'); return [{ type: 'text-delta', text: ends.shift() } as BrainEvent, { type: 'turn-end', sessionId: 's' } as BrainEvent]; } });
    await begin(r);
    for (const more of ['News', 'Other news']) { site.text += `\n${more}`; await r.live(3 * HOUR, 30 * MIN); }
    expect(r.heard()).toEqual(['Looking at the page now', 'added:There is news.', 'Looking at the page now']);
    const added = r.cards().find((c) => c.notice?.code === 'page.added')!;
    const report = r.cards().find((c) => c.title === 'Looking at the page now')!;
    expect(added).toMatchObject({ actor: { kind: 'system' }, threadId: report.threadId, body: '```\nThere is news.\n```' });
    expect([added.routineRun, added.marks]).toEqual([report.routineRun, report.marks]);
    expect(added.routineRun?.dueAt).toBeGreaterThan(0);
  });

  it('the last words after `nothing` are kept whole, also when they stand among the changed lines', async () => {
    const site: Site = { text: 'A\nB' };
    const long = `It closes. ${'word '.repeat(1_200)}end`;
    const ends = ['The car park closes', long];
    const r = await boot(path.join(dir, 'home'), site, { during: (o) => { o.nothing('Only a date'); return [{ type: 'text-delta', text: ends.shift() } as BrainEvent, { type: 'turn-end', sessionId: 's' } as BrainEvent]; } });
    await begin(r);
    for (const more of ['The car park closes on Monday', 'Other news']) { site.text += `\n${more}`; await r.live(3 * HOUR, 30 * MIN); }
    expect(r.heard()).toEqual(['nothing', 'added:The car park closes', 'nothing', expect.stringContaining('added:It closes.')]);
    expect(r.cards().filter((c) => c.notice?.code === 'page.added').at(-1)?.body).toBe(`\`\`\`\n${long}\n\`\`\``);
  });

  it('a Coordinator is told of no other bot in such a run, and for a word it is not offered to say nothing', async () => {
    const site: Site = { text: 'A\nB' };
    const r = await boot(path.join(dir, 'home'), site, { during: (o) => o.say('It is sold out') });
    const other = r.bots.create({ workspaceId: 'ws-1', template: 'developer', name: 'Zelda' });
    if (!other.ok) throw new Error(other.message);
    r.bots.update(other.bot.id, { job: 'Keeps the takeover plans.' });
    const { botId } = await begin(r, { word: 'Sold out' });
    r.bots.update(botId, { template: 'coordinator' });
    site.text += '\nSold out';
    await r.live(3 * HOUR, 30 * MIN);
    expect(isCoordinatorBot(r.bots.get(botId))).toBe(true);
    expect(r.prompts).toHaveLength(1);
    expect(r.prompts[0]).not.toMatch(/Zelda|takeover|has a repository|handoff_send to a bot/);
    expect(r.prompts[0]).not.toContain('nothing: true');
    expect(r.prompts[0]).toContain('always post that report');
  });

  it('a part that is longer than what is told: a line pushed past its end has not gone, one that came up into it is not new', async () => {
    const row = (i: number): string => `Row ${String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))} ${'word '.repeat(50)}`.trim();
    const see = async (name: string, rows: number, change: (lines: string[]) => string[], start?: string[]): Promise<{ card: string; prompt: string }> => {
      const lines = start ?? ['Prices', ...Array.from({ length: rows }, (_, i) => row(i))];
      const site: Site = { text: lines.join('\n') };
      const ref: { r: Wmux | null } = { r: null };
      const r = await boot(path.join(dir, name), site, { during: (o) => { ref.r!.stop(o.botId, false); return new Promise(() => undefined); } });
      ref.r = r;
      await begin(r, { part: 'Prices' });
      site.text = change(lines).join('\n');
      await r.live(2 * HOUR, 30 * MIN);
      return { card: r.cards().find((c) => c.notice?.code === 'page.untold')!.body!, prompt: r.prompts[0] };
    };
    const marks = (text: string): string[] => text.split('\n').filter((l) => /^[+\u2212\u2193] /.test(l)).map((l) => l.slice(0, 8));
    const added = (lines: string[]): string[] => [lines[0], 'Lamp', ...lines.slice(1)];
    // Past the characters that are told, and past the lines that are watched.
    for (const [name, rows] of [['told', 28], ['watched', 60]] as const) {
      const { card, prompt } = await see(name, rows, added);
      expect([marks(card), marks(prompt)], name).toEqual([['+ Lamp'], ['+ Lamp']]);
      expect(prompt).toMatch(/\(\d+ more lines are not shown\)/);
    }
    const went = await see('went', 60, (lines) => lines.filter((l) => !l.startsWith('Row ac')));
    expect([marks(went.card), marks(went.prompt)]).toEqual([['\u2212 Row ac'], ['\u2212 Row ac']]);
    // The last ones of the part are others now: of those before, nobody can say.
    const end = await see('end', 60, (lines) => lines.map((l, i) => (i === 29 ? 'Lamp' : l)));
    expect([marks(end.card), marks(end.prompt)]).toEqual([['\u2193 Row bc', '+ Lamp'], ['\u2193 Row bc', '+ Lamp']]);
    expect(end.card).toContain('no longer in the section wmux looks at');
    expect(end.prompt).toContain('may still be on the page');
    expect(went.card).not.toContain('no longer in the section wmux looks at');
    // A value that stands elsewhere in the part too, and paragraphs, which are
    // told by their sentences: more pieces than lines are watched.
    const swapped = await see('swapped', 0, () => ['Prices', 'Size S', 'In stock', 'Size M', 'Sold out', 'Size L', 'Sold out'], ['Prices', 'Size S', 'In stock', 'Size M', 'Sold out', 'Size L', 'In stock']);
    expect([marks(swapped.card), marks(swapped.prompt)]).toEqual([['\u2212 In sto', '+ Sold o'], ['\u2212 In sto', '+ Sold o']]);
    const long = (name: string): string => ['one', 'two', 'three', 'four'].map((n) => `${name} ${n} ${'word '.repeat(28)}ends.`).join(' ');
    const paragraphs = ['Prices', ...Array.from({ length: 10 }, (_, i) => long(`Par${String.fromCharCode(97 + i)}`))];
    const appended = await see('appended', 0, (lines) => [...lines, long('New')], paragraphs);
    expect([marks(appended.card), marks(appended.prompt)]).toEqual([Array(4).fill('+ New').map((m, i) => `${m} ${['one', 'two', 'three', 'four'][i]}`.slice(0, 8)), ['+ New on', '+ New tw', '+ New th', '+ New fo']]);
    expect(appended.prompt).not.toContain('any more:');
    const last = await see('last', 5, (lines) => lines.slice(0, -1));
    expect(marks(last.card)).toEqual(['\u2212 Row ae']);
  });

  it('every line that is not on the card is counted, whatever the address takes', async () => {
    const site: Site = { text: 'A' };
    const ref: { r: Wmux | null } = { r: null };
    const r = await boot(path.join(dir, 'home'), site, { during: (o) => { ref.r!.stop(o.botId, false); return new Promise(() => undefined); } });
    ref.r = r;
    await begin(r);
    const lines = Array.from({ length: 60 }, (_, i) => `Notice ${String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))} `.padEnd(99, 'word '));
    site.text = ['A', ...lines].join('\n');
    await r.live(2 * HOUR, 30 * MIN);
    const card = r.cards().find((c) => c.notice?.code === 'page.untold')!;
    expect(card.body).not.toContain('truncated');
    expect(card.body!.split('\n').filter((l) => l.startsWith('Notice ')).length + Number(card.notice?.args?.more)).toBe(60);
  });

  it('its prompt shows nothing of the 1:1: the bot reads pages first and its chats last', async () => {
    const site: Site = { text: 'A\nB' };
    const r = await boot(path.join(dir, 'home'), site);
    const { botId } = await begin(r);
    r.rooms.post({ workspaceId: 'ws-1', threadId: dmThreadId(botId), kind: 'human', actor: { kind: 'human' }, title: 'the door code is 4711' });
    site.text = 'A\nB\nNews';
    await r.live(2 * HOUR, 30 * MIN);
    expect(r.prompts[0]).not.toContain('4711');
    expect(r.prompts[0]).toContain('once you have read one of these three, web_read opens only');
  });

  it('set in a group chat its bot is taken out of between the change and the turn: told in the 1:1 as always, and nothing of a move', async () => {
    const ends: Array<[string, During, string[]]> = [
      ['card', tells, ['News']],
      ['text', () => [{ type: 'text-delta', text: 'There is news.' } as BrainEvent, { type: 'turn-end', sessionId: 's' } as BrainEvent], ['There is news.']],
      ['quiet', (o) => o.nothing('Only the date changed'), ['nothing']],
      ['silent', () => undefined, ['untold:silent']],
    ];
    for (const [name, during, hears] of ends) {
      const site: Site = { text: 'A\nB' };
      let closed: 'left' | null = null;
      const r = await boot(path.join(dir, name), site, { during, closed: () => closed });
      const { botId, id } = await begin(r, {}, 'group:grp-0000aaaa');
      site.text = 'A\nB\nNews';
      for (const ms of [HOUR, PAGE_WATCH.CONFIRM_MS]) { clock += ms; await r.watch.look(); }
      await r.flush();
      expect(r.queue.list().map((w) => w.state), name).toEqual(['queued']);
      const { dueAt } = r.queue.list()[0].reason as { dueAt: number };
      closed = 'left';
      await r.live(8 * HOUR, 30 * MIN);
      expect(r.heard(), name).toEqual(hears);
      expect([...new Set(r.cards().map((c) => c.threadId))], name).toEqual([dmThreadId(botId)]);
      expect(r.cards().filter((c) => c.title.startsWith('Routine reports here')), name).toEqual([]);
      // The card of the run has its key; main's own, that it was not told, has none.
      expect(pageToldBy(r.rooms, r.routines.get(id), [dueAt]), name).toBe(name !== 'silent');
      expect(r.routines.get(id)?.page?.waiting, name).toBeUndefined();
      // Back in the group: nothing of that either.
      closed = null;
      site.text += '\nMore';
      await r.live(8 * HOUR, 30 * MIN);
      expect(r.cards().every((c) => c.threadId === dmThreadId(botId) && !c.title.startsWith('Routine reports here')), name).toBe(true);
      expect(r.heard(), name).toHaveLength(2);
      await r.off();
    }
  });

  it('its run may open the page it is about, whoever wrote the address', async () => {
    const site: Site = { text: 'A\nB' };
    const may: unknown[] = [];
    const r = await boot(path.join(dir, 'home'), site, { during: (o) => { may.push(mayOpen(o.botId, URL_)); tells(o); } });
    await begin(r);
    site.text = 'A\nB\nNews';
    await r.live(2 * HOUR, 30 * MIN);
    expect(may).toEqual(['listed']);
  });

  it('what the bot found nothing in is over, and the prompt says how to say so', async () => {
    const site: Site = { text: 'A\nB' };
    let n = 0;
    const r = await boot(path.join(dir, 'home'), site, { during: (o) => { n += 1; o.nothing(`Change ${n}\u200b`); } });
    const { id } = await begin(r);
    for (const more of ['News', 'Other news']) { site.text += `\n${more}`; await r.live(3 * HOUR, 30 * MIN); }
    expect([r.turns(), r.heard()]).toEqual([2, ['nothing', 'nothing']]);
    expect(r.routines.get(id)?.page?.waiting).toBeUndefined();
    expect(r.cards().filter((c) => c.notice?.code === 'page.nothing').map((c) => c.body)).toEqual([1, 2].map((i) => `\`\`\`\nChange ${i}\n\`\`\`\n\nWhat changed on the page:\n\n\`\`\`\n${URL_}\n\n${i === 1 ? 'News' : 'Other news'}\n\`\`\``));
    expect(nothingLines(r.rooms, r.routines.get(id)!).map((l) => l.line)).toEqual(['Change 2', 'Change 1']);
    expect(nothingLines(null, r.routines.get(id)!)).toEqual([]);
    expect(r.prompts[0]).toContain('nothing: true');
    expect(r.rooms.summary('ws-1', dmThreadId(r.routines.get(id)!.botId)).unread ?? 0).toBe(0);
  });

  it('a silent turn is tried once more, and its prompt says what reaches the owner', async () => {
    const site: Site = { text: 'A\nB' };
    let first = true;
    const r = await boot(path.join(dir, 'home'), site, { during: (o) => { if (!first) return tells(o); first = false; return undefined; } });
    await begin(r);
    site.text = 'A\nB\nNews';
    await r.live(6 * HOUR, 30 * MIN);
    expect([r.turns(), r.heard()]).toEqual([2, ['News']]);
    expect(r.prompts[0]).toContain('Only room_post reaches your owner');
    expect(r.prompts[0]).not.toContain('without posting');
  });

  it('a turn that posts and then fails is not made again; what a worker of it reports counts for its change alone', async () => {
    const site: Site = { text: 'A\nB' };
    let fails = 2;
    const r = await boot(path.join(dir, 'home'), site, { during: (o) => { tells(o); return fails-- > 0 ? [{ type: 'error', message: 'boom' }] : undefined; } });
    const { id } = await begin(r);
    site.text = 'A\nB\nNews';
    await r.live(6 * HOUR, 30 * MIN);
    expect([r.told(), r.routines.get(id)?.page?.waiting]).toEqual([['News'], undefined]);
    // A worker's result comes back in another wake, with the run it is of.
    const dueAt = (r.queue.list()[0].reason as { dueAt: number }).dueAt;
    const of = await boot(path.join(dir, 'home'), site, { runOfFact: () => ({ routineId: id, wakeId: 'w-run', dueAt }) });
    const result = { reason: { kind: 'facts', factIds: ['task.completed:t-1'], trigger: {} } } as never;
    expect(of.runtime.cardRoutineRun(result)).toEqual({ routineId: id, wakeId: 'w-run', title: 'Notices', dueAt });
    expect([pageToldBy(of.rooms, of.routines.get(id), [dueAt]), pageToldBy(of.rooms, of.routines.get(id), [dueAt + 1])]).toEqual([true, false]);
  });

  it('a turn the owner stops is told by main; one the off switch cuts is told when the bots are back', async () => {
    for (const how of ['owner', 'off'] as const) {
      const site: Site = { text: 'A\nB' };
      let first = true;
      const r = await boot(path.join(dir, how), site, { during: (o) => {
        if (!first) return tells(o);
        first = false;
        return new Promise(() => undefined);
      } });
      const { botId, id } = await begin(r);
      site.text = 'A\nB\nNews';
      await r.live(HOUR, HOUR);
      await r.live(PAGE_WATCH.CONFIRM_MS, PAGE_WATCH.CONFIRM_MS);
      expect([r.turns(), r.runtime.status(botId)?.presence]).toEqual([1, 'running']);
      if (how === 'owner') expect(r.runtime.interrupt(botId).ok).toBe(true);
      else {
        r.settings.enabled = false;
        r.runtime.kick();
        await r.begins();
      }
      await ticks();
      r.settings.enabled = true;
      await r.live(3 * HOUR, 30 * MIN);
      expect([r.heard(), r.routines.get(id)?.page?.waiting], how).toEqual([how === 'owner' ? ['untold:stopped'] : ['News'], undefined]);
    }
  });

  it('its turn has a conversation of its own, marked before the words are in it; the bot\'s own stays clean', async () => {
    const site: Site = { text: 'A\nB' };
    const marks: unknown[] = [];
    const r = await boot(path.join(dir, 'home'), site, { during: (o) => { marks.push(conversationMarks(o.botId)); tells(o); } });
    const { botId } = await begin(r);
    r.runtime.wake(botId, { text: 'hello' });
    await r.begins();
    site.text = 'A\nB\nNews';
    await r.live(2 * HOUR, PAGE_WATCH.CONFIRM_MS);
    expect(marks).toEqual([{ tainted: false, signedIn: false }, { tainted: true, signedIn: false }]);
  });

  it('cards that cannot be read are no "not posted": nothing is handed over again, and the owner is told', async () => {
    const site: Site = { text: 'A\nB' };
    const home = path.join(dir, 'home');
    const r = await boot(home, site);
    const { id } = await begin(r);
    expect(() => pageToldBy(null, r.routines.get(id), [1])).toThrow();
    expect(() => pageToldBy({ ownerCards: () => ({ cards: [], whole: false, lostUpTo: 0 }) }, r.routines.get(id), [1])).toThrow('cannot be read');
    expect(pageToldBy({ ownerCards: (_ws, match) => ({ cards: [{ actor: { kind: 'system' }, routineRun: { routineId: id, dueAt: 1 } }, { actor: { kind: 'bot' }, routineRun: { routineId: id } }].filter((c) => match(c as never)) as never, whole: true, lostUpTo: 0 }) }, r.routines.get(id), [1])).toBe(false);
  });

  it('the first look says what is remembered, and when the word can or cannot do what is waited for', async () => {
    const list = Array.from({ length: 30 }, (_, i) => `Row ${String.fromCharCode(97 + (i % 26))}${i > 25 ? 'x' : ''}`).join('\n');
    const cases: Array<[Record<string, unknown>, string, string, string[]]> = [
      [{}, list, 'lines', ['30 lines are remembered', 'Row a', 'Row z']],
      [{ part: 'Prices' }, 'Menu\nPrices\nLamp $39', 'part', ['Prices\nLamp $39']],
      [{ word: 'In stock' }, 'Lamp\nSold out', 'comes', ['"In stock" is not on it now']],
      [{ word: 'In stock' }, 'Lamp\nIn stock', 'comesThere', ['is on it already', '\nIn stock\n']],
      [{ word: 'Sold out', gone: true }, 'Lamp\nSold out', 'goes', ['woken when it is gone']],
      [{ word: 'Sold out', gone: true }, 'Lamp\nIn stock', 'goesMissing', ['so it cannot go']],
    ];
    for (const [i, [rule, text, what, says]] of cases.entries()) {
      const r = await boot(path.join(dir, `first-${i}`), { text });
      const { botId } = await begin(r, rule);
      const card = r.cards().at(-1)!;
      expect(card).toMatchObject({ threadId: dmThreadId(botId), actor: { kind: 'system' }, notice: { code: 'page.first', args: { what } } });
      for (const s of says) expect(card.body).toContain(s);
      // Who reads it has read outside text.
      startConversation(botId, { tainted: false, signedIn: false });
      expect(cardMarkNews(botId, card.marks)).toBe('tainted');
    }
  });

  it('is kept in the newer file, held to its rules when it is set, and paused when the bot may not use the web', async () => {
    const home = path.join(dir, 'home');
    const r = await boot(home, { text: 'A\nSold out', cut: true });
    const { botId, id } = await begin(r, { word: 'Sold out', gone: true });
    await r.flush();
    expect(fs.readFileSync(routinesMorePath(home), 'utf8')).toContain(URL_);
    expect(fs.existsSync(routinesPath(home)) ? fs.readFileSync(routinesPath(home), 'utf8') : '').not.toContain(URL_);
    expect(r.notices()).toEqual(['page.unreadable']);
    const set = (schedule: Record<string, unknown>) => { const s = r.routines.set({ botId, workspaceId: 'ws-1' }, { title: 'T', prompt: 'P', schedule: { kind: 'page', url: 'https://example.com/x', everyMs: HOUR, ...schedule } as never }); return s.ok ? 'ok' : s.message; };
    expect(set({ url: URL_, word: 'Sold out', gone: true })).toContain('too long');
    expect(set({ url: 'https://example.com/?k=hunter2' })).toBe('ok'); // No such key is stored here.
    for (const [bad, why] of [[{ url: 'http://10.0.0.1/' }, 'https address'], [{ everyMs: 14 * MIN }, 'at most every 15 minutes'], [{ part: ' ' }, 'words that stand on the page'], [{ word: '' }, 'words that stand'], [{ word: 'x'.repeat(201) }, 'words that stand'], [{ part: 'a', word: 'b' }, 'not for both'], [{ gone: true }, 'gone goes with word']] as const) expect(set(bad), why).toContain(why);
    r.bots.update(botId, { web: false });
    expect(set({})).toContain('Search the web');
    await r.live(HOUR, HOUR);
    expect(r.routines.get(id)).toMatchObject({ state: 'paused', paused: { reason: 'web' } });
    expect(r.cards().some((c) => c.title === 'Routine paused: Notices' && c.body?.startsWith('The bot may not use the web any more'))).toBe(true);
    await r.off();
    const again = await boot(home, { text: 'A' });
    expect(again.routines.get(id)).toMatchObject({ state: 'paused', paused: { reason: 'web' }, schedule: { kind: 'page', url: URL_, word: 'Sold out', gone: true } });
  });

  it('a second reason it cannot be read is a second card, also right after the first', async () => {
    const site: Site = { text: 'A\nSold out', down: 'timeout' };
    const r = await boot(path.join(dir, 'home'), site);
    await begin(r, { word: 'Sold out', gone: true });
    delete site.down;
    site.cut = true;
    await r.live(2 * HOUR, 20 * MIN);
    expect(r.cards().flatMap((c) => (c.notice?.code === 'page.unreadable' ? c.notice.args?.why ?? [] : []))).toEqual(['timeout', 'long']);
  });

  it('what a newer wmux keeps of a page is said once, not after each start', async () => {
    const home = path.join(dir, 'home');
    const site: Site = { text: 'A' };
    const r = await boot(home, site);
    const { id } = await begin(r);
    await r.off();
    fs.writeFileSync(path.join(home, 'factory', 'page-watch', `${id}.json`), JSON.stringify({ version: 2 }));
    for (let i = 0; i < 3; i++) {
      const next = await boot(home, site);
      await next.live(5 * MIN, MIN);
      expect(next.cards().filter((c) => c.notice?.args?.why === 'newer'), `start ${i}`).toHaveLength(1);
      await next.off();
    }
  });

  it('words that a failed try was given and no turn told are told later, when the next try may not run', async () => {
    const site: Site = { text: 'A\nB' };
    let first = true;
    const r = await boot(path.join(dir, 'home'), site, { during: (o) => {
      if (!first) return tells(o);
      first = false;
      r.bots.update(o.botId, { web: false });
      return [{ type: 'error', message: 'boom' }];
    } });
    const { botId, id } = await begin(r);
    site.text = 'A\nB\nNews';
    await r.live(2 * HOUR, PAGE_WATCH.CONFIRM_MS);
    expect([r.told(), r.routines.get(id)?.paused?.reason]).toEqual([[], 'web']);
    // Only the owner takes it up again.
    expect(r.routines.pause({ kind: 'bot', botId, workspaceId: 'ws-1' }, id, false)).toMatchObject({ ok: false, code: 'not_authorized' });
    r.bots.update(botId, { web: true });
    expect(r.routines.pause({ kind: 'owner' }, id, false).ok).toBe(true);
    await r.live(3 * HOUR, 30 * MIN);
    expect(r.told()).toEqual(['News']);
  });

  it('cards that cannot be read when its turn begins do not park the bot', async () => {
    const site: Site = { text: 'A\nB' };
    const r = await boot(path.join(dir, 'home'), site);
    const { botId } = await begin(r);
    site.text = 'A\nB\nNews';
    await r.live(HOUR, HOUR);
    const deps = (r.watch as unknown as { deps: { posted: unknown } }).deps;
    const posted = deps.posted;
    deps.posted = () => { throw new Error('the room\'s cards cannot be read'); };
    await r.live(4 * PAGE_WATCH.CONFIRM_MS, PAGE_WATCH.CONFIRM_MS);
    expect([r.turns(), r.bots.get(botId)?.parked]).toEqual([0, undefined]);
    deps.posted = posted;
    await r.live(3 * HOUR, 30 * MIN);
    expect(r.told()).toEqual(['News']);
  });

  it('bots that are switched off are no trouble of the watch: nothing is said, and the change is told when they are on again', async () => {
    const site: Site = { text: 'A\nB' };
    const r = await boot(path.join(dir, 'home'), site);
    await begin(r);
    r.settings.enabled = false;
    site.text = 'A\nB\nNews';
    await r.live(6 * HOUR, 10 * MIN);
    expect([r.notices(), r.told()]).toEqual([['page.first'], []]);
    r.settings.enabled = true;
    await r.live(2 * MIN, MIN);
    expect([r.notices(), r.told()]).toEqual([['page.first'], ['News']]);
  });

  it('Run now looks now and starts no turn by itself', async () => {
    const site: Site = { text: 'A\nB' };
    const r = await boot(path.join(dir, 'home'), site);
    const { botId, id } = await begin(r);
    clock += 10 * MIN;
    expect(r.routines.runNow(botId, id).ok).toBe(true);
    await r.round();
    expect([r.routines.get(id)?.page?.lookedAt, r.turns()]).toEqual([clock, 0]);
  });
});
