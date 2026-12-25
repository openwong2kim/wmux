import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOT_FILE_COPY_LIMITS, keepOwnersVersion, sweepOwnersVersions } from '../botFileCopies';
import { BOT_FILE_RECORDS_LIMITS, BotFileRecords, contentHash } from '../botFileRecords';
import { botWorkRoot, botWorkRoots, ensureBotWorkFolder, nextWorkFolder, workFolderName } from '../botWorkFolder';

let dir: string;
beforeEach(() => { dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wp2-work-'))); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const BOT = 'bot-0000000a';

describe('a bot\'s work folder', () => {
  it('another instance has a root of its own, and a name is safe on every system', () => {
    expect(botWorkRoot('/h', '')).toBe(path.join('/h', 'wmux', 'bots'));
    expect(botWorkRoot('/h', '-dev')).toBe(path.join('/h', 'wmux-dev', 'bots'));
    // A clone by that name: the bots' files are not in it.
    fs.mkdirSync(path.join(dir, 'wmux', '.git'), { recursive: true });
    expect(botWorkRoot(dir, '')).toBe(path.join(dir, 'wmux-bots'));
    const before = path.join(dir, 'wmux', 'bots', 'Desk');
    expect(ensureBotWorkFolder({ name: 'Desk', folder: { path: before } }, () => true, botWorkRoot(dir, ''), botWorkRoots(dir, ''))).toMatchObject({ ok: true, path: before });
    expect(['Desk', ' ../a/b ', 'con', 'com1.x', 'a:b. ', '...', '도우미 봇', '\u202egnp'].map(workFolderName))
      .toEqual(['Desk', '-a-b', 'con-bot', 'com1-x-bot', 'a-b', 'Bot', '도우미 봇', 'gnp']);
  });

  it('is a new folder kept with the bot, never one that was there; a deleted one is made again; a link is not used', () => {
    const root = path.join(dir, 'bots');
    fs.mkdirSync(path.join(root, 'Desk'), { recursive: true });
    const save = vi.fn(() => true);
    const first = ensureBotWorkFolder({ name: 'Desk' }, save, root, []);
    expect(first).toEqual({ ok: true, path: path.join(root, 'Desk-2'), made: 'new' });
    expect(save).toHaveBeenCalledWith({ path: path.join(root, 'Desk-2') });
    const bot = { name: 'Renamed', folder: { path: path.join(root, 'Desk-2') } };
    expect(ensureBotWorkFolder(bot, save, root, [])).toEqual({ ok: true, path: path.join(root, 'Desk-2') });
    fs.rmdirSync(path.join(root, 'Desk-2'));
    expect(ensureBotWorkFolder(bot, save, root, [])).toMatchObject({ made: 'again' });
    expect(save).toHaveBeenCalledTimes(1);
    expect(ensureBotWorkFolder({ name: 'x', folder: { path: path.join(dir, 'elsewhere') } }, save, root, []).ok).toBe(false);
    // Not kept: nothing is left behind.
    expect(ensureBotWorkFolder({ name: 'New' }, () => false, root, []).ok).toBe(false);
    expect(fs.existsSync(path.join(root, 'New'))).toBe(false);
    if (process.platform === 'win32') return;
    fs.rmdirSync(path.join(root, 'Desk-2'));
    fs.symlinkSync(dir, path.join(root, 'Desk-2'));
    expect(ensureBotWorkFolder(bot, save, root, []).ok).toBe(false);
  });
});

describe('the record of the bots\' files', () => {
  const put = (rel: string, text: string) => { const p = path.join(dir, 'w', rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  const root = () => path.join(dir, 'w');
  const at = (rel: string) => path.join(root(), rel);
  const marks = (r: BotFileRecords, rel: string, bot = BOT) => r.fileMarks(bot, root(), rel, at(rel));
  const web = { outside: true };
  /** A write as claude does it: recorded, done, ended. */
  function write(r: BotFileRecords, rel: string, content: string, outside: boolean) {
    const call = r.writing(BOT, rel, at(rel), { outside, content, clean: !outside });
    if (!call) throw new Error('not recorded');
    put(rel, content);
    r.ended(BOT, rel, at(rel), call, 'done');
  }

  it('is on disk before the write, and marks by path whatever the file holds', () => {
    const r = new BotFileRecords(dir);
    expect(r.writing(BOT, 'news.md', at('news.md'), { ...web, content: 'from the web' })).not.toBeNull();
    expect(new BotFileRecords(dir).get(BOT, 'news.md')).toMatchObject({ outside: true, pending: { next: contentHash('from the web') } });
    put('news.md', 'from the web');
    put('mine.md', 'the owner\'s');
    const again = new BotFileRecords(dir);
    again.settle(BOT, root());
    expect([marks(again, 'News.md'), marks(again, 'mine.md')]).toEqual([true, false]);
    fs.appendFileSync(at('news.md'), ' and more');
    expect([again.leftSo(BOT, 'news.md', at('news.md')), marks(again, 'news.md')]).toEqual([false, true]);
  });

  it('knows a moved or copied file by its content, for another bot too, after something else took its name', () => {
    const r = new BotFileRecords(dir);
    write(r, 'news.md', 'from the web', true);
    put('sub/old.md', 'from the web');
    write(r, 'news.md', 'clean', false);
    const again = new BotFileRecords(dir);
    expect([marks(again, 'news.md'), marks(again, 'sub/old.md'), marks(again, 'sub/old.md', 'bot-0000000b')]).toEqual([false, true, true]);
    expect([root(), at('sub')].map((d) => again.folderMarks(BOT, root(), d))).toEqual([true, true]);
    again.forget(BOT);
    expect(marks(new BotFileRecords(dir), 'sub/old.md')).toBe(true);
    fs.rmSync(at('sub/old.md'));
    expect(again.folderMarks(BOT, root(), root())).toBe(false);
  });

  it('a file is the bot\'s own only when a write of its own made it and nobody changed it; a recorded one of the owner\'s never is', () => {
    const r = new BotFileRecords(dir);
    write(r, 'mine.md', 'v1', false);
    write(r, 'mine.md', 'v2', true);
    expect(r.ownUnchanged(BOT, 'mine.md', at('mine.md'))).toBe(true);
    put('report.md', 'the owner\'s');
    write(r, 'report.md', 'edited once', false);
    expect([r.ownUnchanged(BOT, 'report.md', at('report.md')), r.leftSo(BOT, 'report.md', at('report.md'))]).toEqual([false, true]);
    // The owner put another file in its place, and the bot edited that one.
    put('mine.md', 'the owner\'s now');
    expect(r.ownUnchanged(BOT, 'mine.md', at('mine.md'))).toBe(false);
    write(r, 'mine.md', 'edited', false);
    expect(r.ownUnchanged(BOT, 'mine.md', at('mine.md'))).toBe(false);
  });

  it('a write that failed, or that nobody saw end and never landed, leaves the record as it was', () => {
    const r = new BotFileRecords(dir);
    put('report.md', 'the owner\'s');
    for (const how of ['failed', 'unknown'] as const) {
      const call = r.writing(BOT, 'report.md', at('report.md'), { ...web, content: 'x' })!;
      r.ended(BOT, 'report.md', at('report.md'), call, how);
      expect(r.get(BOT, 'report.md'), how).toBeNull();
    }
    write(r, 'news.md', 'web', true);
    const before = r.get(BOT, 'news.md');
    const call = r.writing(BOT, 'news.md', at('news.md'), { outside: false, content: 'clean', clean: true })!;
    expect(marks(r, 'news.md')).toBe(true);
    r.ended(BOT, 'news.md', at('news.md'), call, 'failed');
    expect(r.get(BOT, 'news.md')).toEqual(before);
    // A new file that never came: no record, and nothing else marks for it.
    r.writing(BOT, 'gone.md', at('gone.md'), { ...web, content: 'never' });
    put('other.md', 'something else');
    expect(marks(r, 'other.md')).toBe(false);
    const next = new BotFileRecords(dir);
    next.settle(BOT, root());
    expect(next.get(BOT, 'gone.md')).toBeNull();
  });

  it('while a change runs and the file is not where it was, any file counts; not after the next turn began', () => {
    const r = new BotFileRecords(dir);
    write(r, 'a.md', 'web', true);
    r.writing(BOT, 'a.md', at('a.md'), { ...web, content: 'web 2' });
    fs.rmSync(at('a.md'));
    put('moved.md', 'web 2');
    put('other.md', 'x');
    expect(marks(r, 'other.md')).toBe(true);
    const next = new BotFileRecords(dir);
    next.settle(BOT, root());
    expect([marks(next, 'other.md'), marks(next, 'moved.md')]).toEqual([false, true]);
  });

  it('the end of an earlier write does not decide for a later one of the same file', () => {
    const r = new BotFileRecords(dir);
    const one = r.writing(BOT, 'a.md', at('a.md'), { ...web, content: '1' })!;
    const two = r.writing(BOT, 'a.md', at('a.md'), { outside: false, content: '2', clean: true })!;
    put('a.md', '1');
    r.ended(BOT, 'a.md', at('a.md'), one, 'done');
    expect(r.get(BOT, 'a.md')).toMatchObject({ outside: true, pending: {} });
    put('a.md', '2');
    r.ended(BOT, 'a.md', at('a.md'), two, 'done');
    expect(marks(r, 'a.md')).toBe(false);
  });

  it('a marked file the owner changed is known by content once a command moves it', () => {
    const r = new BotFileRecords(dir);
    write(r, 'd/news.md', 'web', true);
    put('d/news.md', 'web, changed');
    expect(r.remember(BOT, root(), at('d'))).toBe(true);
    fs.renameSync(at('d'), at('e'));
    expect(marks(new BotFileRecords(dir), 'e/news.md')).toBe(true);
  });

  it('an empty file with a mark says nothing of the other empty ones', () => {
    const r = new BotFileRecords(dir);
    write(r, 'a.md', '', true);
    put('b.md', '');
    expect([marks(r, 'a.md'), marks(r, 'b.md')]).toEqual([true, false]);
  });

  it('records that cannot be read, or saved, mark every read and let nothing be written', () => {
    const file = path.join(dir, 'factory', 'bot-files.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{');
    const r = new BotFileRecords(dir);
    put('a.md', 'x');
    expect([marks(r, 'a.md'), r.folderMarks(BOT, root(), root()), r.writing(BOT, 'b.md', at('b.md'), { outside: false, content: '' }), r.remember(BOT, root(), at('a.md'))]).toEqual([true, true, null, false]);
    r.forget(BOT);
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
  });
});

describe('the owner\'s version of a file a bot changes', () => {
  const kept = () => path.join(dir, 'factory', 'bot-file-copies', BOT);
  const contents = () => fs.readdirSync(kept()).filter((n) => n.endsWith('.bin')).map((n) => fs.readFileSync(path.join(kept(), n), 'utf8')).sort();

  it('no copy takes another\'s place; they go after 30 days, past anything else in the folder', () => {
    const file = path.join(dir, 'report.md');
    for (const v of ['the owner\'s', 'one a command left', 'the owner\'s']) {
      fs.writeFileSync(file, v);
      expect(keepOwnersVersion(dir, BOT, 'report.md', file)).toBeNull();
    }
    expect(contents()).toEqual(['one a command left', 'the owner\'s']);
    const notes = fs.readdirSync(kept()).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(kept(), n), 'utf8')));
    expect(notes).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'report.md', hash: contentHash('the owner\'s') })]));
    fs.writeFileSync(path.join(kept(), '..', '.DS_Store'), 'x');
    sweepOwnersVersions(dir, Date.now(), true);
    expect(contents()).toHaveLength(2);
    sweepOwnersVersions(dir, Date.now() + BOT_FILE_COPY_LIMITS.KEEP_MS + 60_000, true);
    expect(contents()).toEqual([]);
  });

  it('a file too big, or copies at their limit: the file is not changed', () => {
    const file = path.join(dir, 'report.md');
    fs.writeFileSync(file, 'x');
    fs.mkdirSync(kept(), { recursive: true });
    fs.writeFileSync(path.join(kept(), 'a.bin'), '');
    fs.truncateSync(path.join(kept(), 'a.bin'), BOT_FILE_COPY_LIMITS.BOT_BYTES);
    expect(keepOwnersVersion(dir, BOT, 'report.md', file)).toContain('500 MB');
    fs.rmSync(path.join(kept(), 'a.bin'));
    fs.truncateSync(file, BOT_FILE_COPY_LIMITS.FILE_BYTES + 1);
    expect(keepOwnersVersion(dir, BOT, 'report.md', file)).toContain('too big');
    expect(contents()).toEqual([]);
  });
});

it('names the folder a new bot would get, as it is then made, and makes none', () => {
  const root = path.join(dir, 'preview');
  expect([nextWorkFolder('', root), nextWorkFolder('Ada', root)]).toEqual([root, path.join(root, 'Ada')]);
  expect(fs.existsSync(root)).toBe(false);
  for (const name of ['Ada', 'Ada', 'a/b: c']) {
    const next = nextWorkFolder(name, root);
    const made = ensureBotWorkFolder({ name }, () => true, root, [root]) as { path: string };
    expect(path.basename(made.path)).toBe(path.basename(next));
  }
  expect(path.basename(nextWorkFolder('Ada', root))).toBe('Ada-3');
});

it('what a bot made counts after its record made room for others, until the files are gone', () => {
  const records = new BotFileRecords(dir);
  const root = path.join(dir, 'Desk');
  fs.mkdirSync(root, { recursive: true });
  const make = (name: string, text: string, r = records): void => {
    const abs = path.join(root, name);
    const call = r.writing(BOT, name, abs, { outside: false, content: text, clean: true });
    fs.writeFileSync(abs, text);
    r.ended(BOT, name, abs, call!, 'done');
  };
  make('a.md', 'x'.repeat(100));
  make('b.md', 'x'.repeat(10));
  // Fill the list: the oldest record goes, its bytes stay counted, on disk too.
  const inner = records as unknown as { data: { bots: Map<string, Map<string, unknown>> } };
  const files = inner.data.bots.get(BOT)!;
  for (let i = files.size; i < BOT_FILE_RECORDS_LIMITS.PATHS_PER_BOT; i += 1) files.set(`k${i}`, { path: `k${i}`, hash: null, outside: false, at: 1 });
  make('c.md', 'x');
  expect(records.get(BOT, 'a.md')).toBeNull();
  for (const r of [records, new BotFileRecords(dir)]) expect(r.madeBytes(BOT, root)).toBe(111);
  // Files with words from a connected folder make room too: they are known by content as well.
  const call = records.writing(BOT, 'sums.md', path.join(root, 'sums.md'), { outside: false, folders: ['/docs'], content: 'owes 82,000', clean: true });
  fs.writeFileSync(path.join(root, 'sums.md'), 'owes 82,000');
  records.ended(BOT, 'sums.md', path.join(root, 'sums.md'), call!, 'done');
  const now = (records as unknown as { data: { bots: Map<string, Map<string, unknown>> } }).data.bots.get(BOT)!;
  for (const [k, f] of now) if (k !== 'sums.md') now.set(k, { ...(f as object), outside: true });
  make('d.md', '');
  expect(records.get(BOT, 'sums.md')).toBeNull();
  expect(records.foldersIn(BOT, root, path.join(root, 'sums.md'))).toEqual(['/docs']);
  for (const [k, f] of now) now.set(k, { ...(f as object), outside: false });
  // Past the limit the folder itself is asked: removed files count no more.
  fs.rmSync(path.join(root, 'a.md'));
  expect(records.madeBytes(BOT, root, 50)).toBe(22);
});
