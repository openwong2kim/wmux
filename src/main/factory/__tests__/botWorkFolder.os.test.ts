import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotFileRecords } from '../botFileRecords';
import { botWorkRoot, ensureBotWorkFolder, workFolderName } from '../botWorkFolder';

let dir: string;
beforeEach(() => { dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wp2-work-'))); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const BOT = 'bot-0000000a';

describe('a bot\'s work folder', () => {
  it('another instance has a root of its own, and a name is safe on every system', () => {
    expect(botWorkRoot('/h', '')).toBe(path.join('/h', 'wmux', 'bots'));
    expect(botWorkRoot('/h', '-dev')).toBe(path.join('/h', 'wmux-dev', 'bots'));
    expect(['Desk', ' ../a/b ', 'con', 'com1.x', 'a:b. ', '...', '도우미 봇', '\u202egnp'].map(workFolderName))
      .toEqual(['Desk', '-a-b', 'con-bot', 'com1-x-bot', 'a-b', 'Bot', '도우미 봇', 'gnp']);
  });

  it('is a new folder kept with the bot, never one that was there; a deleted one is made again; a link is not used', () => {
    const root = path.join(dir, 'bots');
    fs.mkdirSync(path.join(root, 'Desk'), { recursive: true });
    const save = vi.fn(() => true);
    const first = ensureBotWorkFolder({ name: 'Desk' }, save, root);
    expect(first).toEqual({ ok: true, path: path.join(root, 'Desk-2'), made: 'new' });
    expect(save).toHaveBeenCalledWith({ path: path.join(root, 'Desk-2') });
    const bot = { name: 'Renamed', folder: { path: path.join(root, 'Desk-2') } };
    expect(ensureBotWorkFolder(bot, save, root)).toEqual({ ok: true, path: path.join(root, 'Desk-2') });
    fs.rmdirSync(path.join(root, 'Desk-2'));
    expect(ensureBotWorkFolder(bot, save, root)).toMatchObject({ made: 'again' });
    expect(save).toHaveBeenCalledTimes(1);
    expect(ensureBotWorkFolder({ name: 'x', folder: { path: path.join(dir, 'elsewhere') } }, save, root).ok).toBe(false);
    // Not kept: nothing is left behind.
    expect(ensureBotWorkFolder({ name: 'New' }, () => false, root).ok).toBe(false);
    expect(fs.existsSync(path.join(root, 'New'))).toBe(false);
    if (process.platform === 'win32') return;
    fs.rmdirSync(path.join(root, 'Desk-2'));
    fs.symlinkSync(dir, path.join(root, 'Desk-2'));
    expect(ensureBotWorkFolder(bot, save, root).ok).toBe(false);
  });
});

describe('the record of a bot\'s files', () => {
  const put = (rel: string, text: string) => { const p = path.join(dir, 'w', rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  const root = () => path.join(dir, 'w');

  it('is on disk before the write, marks by path whatever the file holds, and by content once it was moved or copied', () => {
    const r = new BotFileRecords(dir);
    expect(r.writing(BOT, 'news.md', { outside: true, whole: true })).toBe(true);
    // Before the write has run, a restart already knows.
    expect(new BotFileRecords(dir).get(BOT, 'news.md')).toMatchObject({ outside: true, hash: null });
    const p = put('news.md', 'from the web');
    r.written(BOT, 'news.md', p);
    const own = put('mine.md', 'the owner\'s');
    const again = new BotFileRecords(dir);
    expect(again.fileMarks(BOT, root(), 'News.md', p)).toBe(true);
    expect(again.fileMarks(BOT, root(), 'mine.md', own)).toBe(false);
    const copy = put('sub/copy.md', 'from the web');
    expect(again.fileMarks(BOT, root(), 'sub/copy.md', copy)).toBe(true);
    expect([root(), path.join(root(), 'sub')].map((d) => again.folderMarks(BOT, root(), d))).toEqual([true, true]);
    fs.rmSync(copy);
    expect(again.folderMarks(BOT, root(), path.join(root(), 'sub'))).toBe(false);
    // The owner changed it: still by its path, and no longer the bot's to change.
    expect(again.unchanged(BOT, 'news.md', p)).toBe(true);
    fs.appendFileSync(p, ' and more');
    expect([again.unchanged(BOT, 'news.md', p), again.fileMarks(BOT, root(), 'news.md', p)]).toEqual([false, true]);
  });

  it('an edit keeps the mark, a whole new content from a clean conversation takes it off', () => {
    const r = new BotFileRecords(dir);
    r.writing(BOT, 'a.md', { outside: true, whole: true });
    r.writing(BOT, 'a.md', { outside: false, whole: false });
    expect(r.get(BOT, 'a.md')?.outside).toBe(true);
    r.writing(BOT, 'a.md', { outside: false, whole: true });
    expect(r.get(BOT, 'a.md')?.outside).toBe(false);
  });

  it('a write that never finished and is not where it was: any file may be it', () => {
    const r = new BotFileRecords(dir);
    r.writing(BOT, 'gone.md', { outside: true, whole: true });
    const p = put('other.md', 'x');
    expect(r.fileMarks(BOT, root(), 'other.md', p)).toBe(true);
  });

  it('records that cannot be read mark every read and let nothing be written', () => {
    const file = path.join(dir, 'factory', 'bot-files', `${BOT}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{');
    const r = new BotFileRecords(dir);
    const p = put('a.md', 'x');
    expect([r.readable(BOT), r.any(BOT), r.fileMarks(BOT, root(), 'a.md', p), r.folderMarks(BOT, root(), root()), r.writing(BOT, 'b.md', { outside: false, whole: true })])
      .toEqual([false, true, true, true, false]);
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
  });
});
