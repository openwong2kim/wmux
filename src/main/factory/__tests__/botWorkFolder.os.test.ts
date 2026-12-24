import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotFileRecords, contentHash } from '../botFileRecords';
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

describe('the record of the bots\' files', () => {
  const put = (rel: string, text: string) => { const p = path.join(dir, 'w', rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  const root = () => path.join(dir, 'w');
  const marks = (r: BotFileRecords, rel: string, bot = BOT) => r.fileMarks(bot, root(), rel, path.join(root(), rel));

  it('is on disk with the content before the write, and marks by path whatever the file holds', () => {
    const r = new BotFileRecords(dir);
    expect(r.writing(BOT, 'news.md', { outside: true, content: 'from the web' })).toBe(true);
    expect(new BotFileRecords(dir).get(BOT, 'news.md')).toMatchObject({ outside: true, hash: contentHash('from the web') });
    const p = put('news.md', 'from the web');
    put('mine.md', 'the owner\'s');
    r.written(BOT, 'news.md', p);
    const again = new BotFileRecords(dir);
    expect([marks(again, 'News.md'), marks(again, 'mine.md')]).toEqual([true, false]);
    expect(again.unchanged(BOT, 'news.md', p)).toBe(true);
    fs.appendFileSync(p, ' and more');
    expect([again.unchanged(BOT, 'news.md', p), marks(again, 'news.md')]).toEqual([false, true]);
  });

  it('knows a moved or copied file by its content, for another bot too, after something else took its name', () => {
    const r = new BotFileRecords(dir);
    r.writing(BOT, 'news.md', { outside: true, content: 'from the web' });
    put('sub/old.md', 'from the web');
    r.writing(BOT, 'news.md', { outside: false, content: 'clean' });
    r.written(BOT, 'news.md', put('news.md', 'clean'), { content: 'clean' });
    const again = new BotFileRecords(dir);
    expect([marks(again, 'news.md'), marks(again, 'sub/old.md'), marks(again, 'sub/old.md', 'bot-0000000b')]).toEqual([false, true, true]);
    expect([root(), path.join(root(), 'sub')].map((d) => again.folderMarks(BOT, root(), d))).toEqual([true, true]);
    again.forget(BOT);
    expect(marks(new BotFileRecords(dir), 'sub/old.md')).toBe(true);
    fs.rmSync(path.join(root(), 'sub', 'old.md'));
    expect(again.folderMarks(BOT, root(), root())).toBe(false);
  });

  it('the mark comes off only once a whole clean content is there; an edit keeps it', () => {
    const r = new BotFileRecords(dir);
    r.writing(BOT, 'a.md', { outside: true, content: 'web' });
    const p = put('a.md', 'web');
    r.written(BOT, 'a.md', p);
    // Allowed, but it never landed.
    r.writing(BOT, 'a.md', { outside: false, content: 'clean' });
    r.written(BOT, 'a.md', p, { content: 'clean' });
    expect(r.get(BOT, 'a.md')?.outside).toBe(true);
    r.writing(BOT, 'a.md', { outside: false });
    fs.writeFileSync(p, 'web, edited');
    r.written(BOT, 'a.md', p);
    expect(r.get(BOT, 'a.md')).toMatchObject({ outside: true, hash: contentHash('web, edited') });
    put('b.md', 'web, edited');
    expect(marks(r, 'b.md')).toBe(true);
    r.writing(BOT, 'a.md', { outside: false, content: 'clean' });
    fs.writeFileSync(p, 'clean');
    r.written(BOT, 'a.md', p, { content: 'clean' });
    expect(marks(r, 'a.md')).toBe(false);
  });

  it('an edit whose end was never seen is taken as the file is at the next turn; one whose file is gone makes any file count', () => {
    const r = new BotFileRecords(dir);
    r.writing(BOT, 'a.md', { outside: true, content: 'web' });
    r.writing(BOT, 'a.md', { outside: true });
    put('other.md', 'x');
    expect(marks(r, 'other.md')).toBe(true);
    put('a.md', 'web 2');
    expect(marks(r, 'other.md')).toBe(false);
    const next = new BotFileRecords(dir);
    next.settle(BOT, root());
    expect(next.get(BOT, 'a.md')).toEqual(expect.not.objectContaining({ pending: true }));
    put('moved.md', 'web 2');
    expect(marks(next, 'moved.md')).toBe(true);
  });

  it('an empty file with a mark says nothing of the other empty ones', () => {
    const r = new BotFileRecords(dir);
    r.writing(BOT, 'a.md', { outside: true, content: '' });
    r.written(BOT, 'a.md', put('a.md', ''));
    put('b.md', '');
    expect([marks(r, 'a.md'), marks(r, 'b.md')]).toEqual([true, false]);
  });

  it('records that cannot be read, or saved, mark every read and let nothing be written', () => {
    const file = path.join(dir, 'factory', 'bot-files.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{');
    const r = new BotFileRecords(dir);
    put('a.md', 'x');
    expect([marks(r, 'a.md'), r.folderMarks(BOT, root(), root()), r.writing(BOT, 'b.md', { outside: false, content: '' })]).toEqual([true, true, false]);
    r.forget(BOT);
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
  });
});
