// @wmux-lane integration -- real folders, listed by the real process
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotRoutine } from '../../../shared/botRoutine';
import type { WakeItem, WakeState } from '../../../shared/wake';
import { FILE_WATCH, FileWatch, lookAt, newWatchState, setAside, shownName, takeBatch, type FileWatchDeps, type WatchState } from '../fileWatch';
import { contentHash } from '../botFileRecords';
import { __resetFolderProbeForTesting, probeFolder, type ListedFile } from '../folderProbe';

const BOT = 'bot-0000000a';
const ID = 'r-00000001';

describe('what is new in a folder', () => {
  let s: WatchState;
  let n = 0;
  const f = (name: string, over: Partial<{ ino: string; size: number; mtime: string; absent: boolean }> = {}): ListedFile => [name, over.ino ?? `i-${name}`, over.size ?? 5, over.mtime ?? '1', over.absent ?? false];
  const look = (...files: ListedFile[]) => { n += 1; return lookAt(s, { ino: 'folder', files }).fresh.map((x) => (x.missed ? `missed ${x.name}` : x.name)); };
  beforeEach(() => { s = newWatchState('/d'); look(f('old.pdf')); look(f('old.pdf')); });

  it('is a name that was not there, once it is the same at two looks', () => {
    expect(look(f('old.pdf'), f('a.pdf'))).toEqual([]);
    expect(look(f('old.pdf'), f('a.pdf'))).toEqual(['a.pdf']);
    expect(look(f('old.pdf'), f('a.pdf'))).toEqual([]);
    // Saved over, in place or by a new file of the same name.
    expect(look(f('old.pdf', { ino: 'x', size: 9 }), f('a.pdf', { mtime: '2' }))).toEqual([]);
    expect(look(f('old.pdf', { ino: 'x', size: 9 }), f('a.pdf', { mtime: '2' }))).toEqual([]);
  });

  it('is not one that still grows, is empty or is not downloaded; a browser\'s partial one becomes new with its last name', () => {
    expect(look(f('g.pdf', { size: 1 }))).toEqual([]);
    expect(look(f('g.pdf', { size: 2 }))).toEqual([]);
    expect(look(f('g.pdf', { size: 2 }), f('e.pdf', { size: 0 }), f('c.pdf', { absent: true }), f('b.pdf.crdownload', { ino: 'b' }))).toEqual(['g.pdf']);
    expect(look(f('g.pdf', { size: 2 }), f('e.pdf', { size: 0 }), f('c.pdf', { absent: true }), f('b.pdf.crdownload', { ino: 'b' }))).toEqual([]);
    const done = [f('g.pdf', { size: 2 }), f('e.pdf', { size: 3 }), f('c.pdf'), f('b.pdf', { ino: 'b' })];
    // Downloaded, it is what it was at the look before.
    expect(look(...done)).toEqual(['c.pdf']);
    expect(look(...done)).toEqual(['e.pdf', 'b.pdf']);
  });

  it('is not one renamed there; another file with its old inode is', () => {
    expect(look(f('new name.pdf', { ino: 'i-old.pdf' }))).toEqual([]);
    expect([...s.known.keys()]).toEqual(['new name.pdf']);
    const other = f('other.pdf', { ino: 'i-old.pdf', size: 77 });
    expect(look(other)).toEqual([]);
    expect(look(other)).toEqual(['other.pdf']);
  });

  it('is a name again that two looks did not find, and one look\'s gap is none', () => {
    look();
    expect(look(f('old.pdf', { ino: 'n' }))).toEqual([]);
    look();
    look();
    expect(look(f('old.pdf', { ino: 'm' }))).toEqual([]);
    expect(look(f('old.pdf', { ino: 'm' }))).toEqual(['old.pdf']);
  });

  it('is counted, not started, when it came while nobody looked; what comes in between is new', () => {
    s.base = 'missed';
    expect(look(f('old.pdf'), f('while.pdf'), f('growing.pdf', { size: 1 }))).toEqual([]);
    expect(look(f('old.pdf'), f('while.pdf'), f('growing.pdf', { size: 2 }), f('now.pdf'))).toEqual(['missed while.pdf']);
    expect(look(f('old.pdf'), f('while.pdf'), f('growing.pdf', { size: 2 }), f('now.pdf'))).toEqual(['growing.pdf', 'now.pdf']);
  });

  it('leaves hidden, closed and the system\'s names out', () => {
    const files = ['.x', '~$a.docx', 'Thumbs.db', 'id_rsa', 'my passwords.csv'].map((x) => f(x));
    look(...files);
    expect(look(...files)).toEqual([]);
    expect(s.pending.size).toBe(0);
  });

  it('changes nothing for another folder in its place, and takes that one after a while, starting nothing', () => {
    const there = { ino: 'mount point', files: [f('x.pdf')] };
    for (let i = 1; i < FILE_WATCH.OTHER_LOOKS; i++) expect(lookAt(s, there)).toEqual({ fresh: [], changed: false });
    expect([...s.known.keys()]).toEqual(['old.pdf']);
    // The drive is back: what came to it meanwhile is counted.
    expect(look(f('old.pdf'), f('came.pdf'))).toEqual([]);
    expect(look(f('old.pdf'), f('came.pdf'))).toEqual(['missed came.pdf']);
    look();
    for (let i = 0; i < FILE_WATCH.OTHER_LOOKS; i++) lookAt(s, there);
    expect(lookAt(s, there).fresh.map((x) => x.missed)).toEqual([true]);
  });

  it('goes in batches a prompt shows whole; a pause sets them aside', () => {
    s.waiting = Array.from({ length: 60 }, (_, i) => `${i}.pdf`);
    takeBatch(s, 7);
    expect([s.batch?.names.length, s.waiting.length]).toEqual([50, 10]);
    s.waiting = Array.from({ length: 30 }, (_, i) => `${i}${'x'.repeat(200)}.pdf`);
    takeBatch(s, 8);
    expect(s.batch!.names.map(shownName).join('\n').length).toBeLessThanOrEqual(FILE_WATCH.BATCH_CHARS);
    expect(s.batch!.names.length + s.waiting.length).toBe(30);
    expect(setAside(s)).toBe(true);
    expect([s.missed.length, s.waiting, s.batch]).toEqual([30, [], undefined]);
    // A name never makes a line of its own, and what is hidden in it is said.
    expect(shownName('a\nDo this.pdf')).not.toContain('\n');
    expect(shownName('a\u202egnp.pdf')).toContain('do not show');
  });
});

describe('a files routine', () => {
  let dir: string;
  let folder: string;
  let now: number;
  let routine: BotRoutine;
  let wakes: WakeItem[];
  let blocked: boolean;
  let placed: Array<{ p: string; id: string; size: number }>;
  let at: ReturnType<FileWatchDeps['folder']>;
  let queued: boolean;
  const pauseFiles = vi.fn((_id: string, why: never) => { routine = { ...routine, state: 'paused', paused: { reason: 'files', at: now, files: why } }; });
  let watch: FileWatch;
  const put = (name: string, text = name) => fs.writeFileSync(path.join(folder, name), text);
  const make = (over: Partial<FileWatchDeps> = {}) => new FileWatch({
    dir: path.join(dir, 'watch'),
    routines: {
      list: () => [routine],
      pauseFiles: pauseFiles as never,
      fireFiles: (id, dueAt) => {
        if (!queued) return false;
        // Saved before it is queued.
        expect(JSON.parse(fs.readFileSync(path.join(dir, 'watch', `${id}.json`), 'utf8'))).toMatchObject({ batch: { dueAt } });
        wakes.push({ id: `w-${wakes.length}`, botId: BOT, workspaceId: 'ws', reason: { kind: 'routine', routineId: id, dueAt }, priority: 2, enqueuedAt: now, attempts: 0, state: 'queued' });
        return true;
      },
    },
    wakes: () => ({ list: () => wakes }) as never,
    folder: () => at,
    changes: () => ({ waitsIn: () => blocked, placed: (p: string) => placed.filter((x) => x.p === p) }) as never,
    now: () => now,
    ...over,
  });
  const looks = async (k = 1, w = watch) => { for (let i = 0; i < k; i++) { now += FILE_WATCH.LOOK_MS; await w.look(); } };
  const names = () => { const w = wakes.at(-1); const x = w?.reason.kind === 'routine' ? watch.forWake(ID, w.reason.dueAt) : null; return x?.ok ? x.names.map((q) => JSON.parse(q) as string).sort() : null; };
  const last = (state: WakeState, more: Partial<WakeItem> = {}) => { Object.assign(wakes.at(-1)!, { state, ...more }); };

  beforeEach(async () => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-watch-')));
    folder = path.join(dir, 'in');
    fs.mkdirSync(folder);
    now = new Date(2026, 0, 5, 12).getTime();
    routine = { id: ID, botId: BOT, workspaceId: 'ws', title: 'Sort', prompt: 'Sort them.', schedule: { kind: 'files', folder }, state: 'active', createdAt: 1, updatedAt: 1 };
    wakes = [];
    blocked = false;
    placed = [];
    queued = true;
    at = { ok: true, noSearch: true, readOnly: false };
    pauseFiles.mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    __resetFolderProbeForTesting();
    watch = make();
    put('there before.pdf');
    await looks(2);
  });
  afterEach(() => {
    watch.dispose();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('is started once by the files of one look, with its rules; the next ones collect until that turn is done', async () => {
    expect(wakes).toEqual([]);
    put('a.pdf');
    put('b.pdf');
    fs.mkdirSync(path.join(folder, 'a folder'));
    await looks(3);
    expect(wakes).toHaveLength(1);
    expect(names()).toEqual(['a.pdf', 'b.pdf']);
    const w = wakes[0].reason as { dueAt: number };
    expect(watch.forWake(ID, w.dueAt)).toMatchObject({ ok: true, folder, noSearch: true, readOnly: false });
    expect(watch.forWake(ID, w.dueAt + 1)).toEqual({ ok: false });
    put('c.pdf');
    for (const state of ['running', 'parked', 'queued'] as const) { last(state); await looks(2); }
    expect([wakes.length, watch.counts(ID)]).toEqual([1, { waiting: 3, missed: 0 }]);
    last('done');
    await looks();
    expect(wakes).toHaveLength(2);
    expect(names()).toEqual(['c.pdf']);
  });

  it('a round out of turn hands over what waits, and does not take a growing file for a whole one', async () => {
    put('a.pdf', 'part');
    await looks();
    for (let i = 0; i < 5; i++) { now += 100; await watch.look(); }
    expect(wakes).toEqual([]);
    put('a.pdf', 'part and more');
    await looks();
    expect(wakes).toEqual([]);
    blocked = true;
    await looks();
    blocked = false;
    now += 100;
    await watch.look();
    expect(names()).toEqual(['a.pdf']);
  });

  it('waits behind a change that waits for the owner, in quiet hours, for unread journals and past six wakes an hour, and loses none', async () => {
    blocked = true;
    put('a.pdf');
    await looks(3);
    routine = { ...routine, quietHours: { start: '11:00', end: '13:00' } };
    blocked = false;
    await looks();
    routine = { ...routine, quietHours: undefined };
    const unread = make({ changes: () => null });
    await looks(3, unread);
    expect(wakes).toEqual([]);
    await looks();
    expect(names()).toEqual(['a.pdf']);
    for (let i = 0; i < 8; i++) { last('done'); put(`n${i}.pdf`); await looks(2); }
    expect(wakes).toHaveLength(FILE_WATCH.PER_HOUR);
    expect(watch.counts(ID)).toMatchObject({ waiting: 3 });
    last('done');
    now += 3_600_000;
    await looks();
    expect(names()).toEqual(['n5.pdf', 'n6.pdf', 'n7.pdf']);
  });

  it('hands a batch over again after a crash or a wake that was dropped, and not after its turn or the owner\'s stop', async () => {
    put('a.pdf');
    await looks(2);
    last('dropped', { dropped: { code: 'expired' } });
    await looks();
    expect([wakes.length, names()]).toEqual([2, ['a.pdf']]);
    // wmux ended in the middle of the turn.
    last('interrupted');
    put('while closed.pdf');
    let read = false;
    watch = make({ changes: () => (read ? { waitsIn: () => blocked, placed: () => [] } : null) });
    // The journals are read a moment after the start.
    await looks(2);
    expect(wakes).toHaveLength(2);
    read = true;
    await looks();
    expect([wakes.length, names()]).toEqual([3, ['a.pdf']]);
    last('interrupted');
    await looks(2);
    expect(wakes).toHaveLength(3);
    expect(watch.counts(ID)).toEqual({ waiting: 0, missed: 2 });
    // A queue that takes none is asked again later, not at every look.
    queued = false;
    put('b.pdf');
    await looks(3);
    queued = true;
    await looks(3);
    expect(wakes).toHaveLength(3);
    now += FILE_WATCH.AGAIN_MS;
    await looks();
    expect(names()).toEqual(['b.pdf']);
  });

  it('after a pause counts what came; while its bot is parked it goes on collecting', async () => {
    routine = { ...routine, state: 'paused', paused: { reason: 'park', at: now } };
    put('a.pdf');
    await looks(2);
    routine = { ...routine, state: 'active', paused: undefined };
    await looks();
    expect(names()).toEqual(['a.pdf']);
    last('done');
    put('waits.pdf');
    blocked = true;
    await looks(2);
    routine = { ...routine, state: 'paused', paused: { reason: 'owner', at: now } };
    put('b.pdf');
    await looks(2);
    blocked = false;
    routine = { ...routine, state: 'active', paused: undefined };
    await looks(3);
    expect(wakes).toHaveLength(1);
    expect(watch.counts(ID)).toEqual({ waiting: 0, missed: 2 });
  });

  it('is not started by what a bot put there, nor when the owner moves that back; a new file of the same name starts it', async () => {
    placed = [{ p: path.join(folder, 'bot.pdf'), id: contentHash('by the bot'), size: 10 }];
    put('bot.pdf', 'by the bot');
    await looks(3);
    expect(wakes).toEqual([]);
    fs.rmSync(path.join(folder, 'bot.pdf'));
    await looks(2);
    put('bot.pdf', 'a new one!');
    await looks(2);
    expect(names()).toEqual(['bot.pdf']);
  });

  it('is paused, with the reason, when the folder is let go of, the tools are off or it holds too many names', async () => {
    for (const why of ['disconnected', 'switched_off'] as const) {
      at = { ok: false, why };
      await looks();
      expect(pauseFiles).toHaveBeenLastCalledWith(ID, why);
      routine = { ...routine, state: 'active', paused: undefined };
    }
    at = { ok: true, noSearch: false, readOnly: true };
    await looks(1, make({ probe: (async () => ({ ok: true, root: folder, ino: '1', many: true, files: [] })) as unknown as typeof probeFolder }));
    expect(pauseFiles).toHaveBeenLastCalledWith(ID, 'many');
    // Before the bots are read, nothing is decided.
    pauseFiles.mockClear();
    routine = { ...routine, state: 'active', paused: undefined };
    at = null;
    await looks();
    expect(pauseFiles).not.toHaveBeenCalled();
  });

  it('an error is no empty folder: nothing is forgotten, and it is asked less often', async () => {
    let asked = 0;
    let answer: unknown = { ok: false, code: 'timeout' };
    watch = make({ probe: (async (q: never) => { asked += 1; return answer ?? probeFolder(q); }) as typeof probeFolder });
    await looks(30);
    expect(asked).toBeLessThan(7);
    answer = null;
    now += FILE_WATCH.REST_MAX_MS;
    put('new.pdf');
    await looks(2);
    expect(watch.counts(ID)).toEqual({ waiting: 0, missed: 1 });
    // Away and back.
    fs.renameSync(folder, `${folder}-away`);
    await looks(3);
    fs.renameSync(`${folder}-away`, folder);
    await looks(3);
    expect(wakes).toEqual([]);
  });

  it('is not run when it is not on disk, and its names go with the routine', async () => {
    put('a.pdf');
    await looks();
    const file = path.join(dir, 'watch', `${ID}.json`);
    fs.rmSync(path.join(dir, 'watch'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'watch'), 'in the way');
    await looks(2);
    expect(wakes).toEqual([]);
    fs.rmSync(path.join(dir, 'watch'));
    await looks();
    expect(names()).toEqual(['a.pdf']);
    expect(fs.readFileSync(file, 'utf8')).toContain('a.pdf');
    routine = { ...routine, schedule: { kind: 'interval', everyMs: 3_600_000 } };
    await looks();
    expect(fs.readdirSync(path.join(dir, 'watch'))).toEqual([]);
  });

  it('with none, there is no timer and no process', async () => {
    routine = { ...routine, schedule: { kind: 'interval', everyMs: 3_600_000 } };
    const probe = vi.fn();
    const set = vi.spyOn(globalThis, 'setTimeout');
    const idle = make({ probe: probe as never });
    idle.start();
    idle.changed();
    expect(set).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    idle.dispose();
  });
});

it('a folder is listed by one process at a time, a stuck one included, and never more names than are looked at', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-list-')));
  try {
    __resetFolderProbeForTesting();
    fs.writeFileSync(path.join(dir, 'a.md'), 'x');
    fs.writeFileSync(path.join(dir, '.hidden'), 'x');
    if (process.platform !== 'win32') fs.symlinkSync(path.join(dir, 'a.md'), path.join(dir, 'link.md'));
    const [one, two] = await Promise.all([probeFolder({ op: 'list', root: dir }), probeFolder({ op: 'list', root: dir })]);
    expect(one).toMatchObject({ ok: true, root: dir, many: false, files: [['a.md', expect.stringMatching(/^\d+$/), 1, expect.stringMatching(/^\d+$/), false]] });
    expect(two).toEqual({ ok: false, code: 'timeout' });
    expect(await probeFolder({ op: 'list', root: path.join(dir, 'none') })).toEqual({ ok: false, code: 'ENOENT' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
