// @wmux-lane integration -- real files, links and folders on disk
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LedgerEntry } from '../../../shared/ledger';
import { keepOwnersVersion } from '../botFileCopies';
import { BotFileRecords } from '../botFileRecords';
import { keepBeforeCommand } from '../botCommandChanges';
import type { BotFilesContext } from '../botFiles';
import { keptVersions, putFiles, putPhotos, restoreVersion } from '../botFolderOwner';
import { keepResearchResults, keepResultsForBot, RESULTS_BYTES, resultsFolderName } from '../botResearchResults';
import { chooseRoot, readRootChoice, resetRoot } from '../botRootChoice';
import { botWorkRoot, botWorkRoots, ensureBotWorkFolder, pickedPlaces } from '../botWorkFolder';

const BOT = 'bot-0000000a';
let dir: string;
let wmux: string;
let folder: string;
let records: BotFileRecords;

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-owner-')));
  wmux = path.join(dir, 'data');
  folder = path.join(dir, 'Desk');
  fs.mkdirSync(wmux);
  fs.mkdirSync(folder);
  records = new BotFileRecords(wmux);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (rel: string, text: string, root = folder): string => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const text = (rel: string): string => fs.readFileSync(path.join(folder, rel), 'utf8');

describe('kept versions', () => {
  it('come back in place, and what they replace is kept too', () => {
    const p = put('a/list.md', 'owner');
    expect(keepOwnersVersion(wmux, BOT, 'a/list.md', p)).toBeNull();
    // What a file holds now is nothing to put back.
    expect(keptVersions(wmux, BOT, folder)).toEqual([]);
    fs.writeFileSync(p, 'the bot\'s');
    const [k] = keptVersions(wmux, BOT, folder);
    expect(k).toMatchObject({ path: 'a/list.md', size: 5 });
    expect(restoreVersion(wmux, BOT, folder, k.id, records)).toEqual({ ok: true });
    expect(text('a/list.md')).toBe('owner');
    const [back] = keptVersions(wmux, BOT, folder);
    expect(restoreVersion(wmux, BOT, folder, back.id, records)).toEqual({ ok: true });
    expect(text('a/list.md')).toBe('the bot\'s');
  });

  it('come back where the file or its folder is gone, and are the owner\'s again', () => {
    const p = put('a/list.md', 'owner');
    keepOwnersVersion(wmux, BOT, 'a/list.md', p);
    const call = records.writing(BOT, 'a/list.md', p, { outside: true, content: 'x' });
    fs.writeFileSync(p, 'x');
    records.ended(BOT, 'a/list.md', p, call!, 'done');
    fs.rmSync(path.join(folder, 'a'), { recursive: true });
    expect(restoreVersion(wmux, BOT, folder, keptVersions(wmux, BOT, folder)[0].id, records)).toEqual({ ok: true });
    expect(text('a/list.md')).toBe('owner');
    expect(records.get(BOT, 'a/list.md')).toBeNull();
    expect(records.fileMarks(BOT, folder, 'a/list.md', p)).toBe(false);
  });

  it('hold outside text by content: it comes back marked, though its path was forgotten', async () => {
    const ctx = { botId: BOT, wmuxDir: wmux, folder, hidden: path.join(dir, 'hidden'), records } as unknown as BotFilesContext;
    const p = path.join(folder, 'news.md');
    const call = records.writing(BOT, 'news.md', p, { outside: true, content: 'from the web' });
    fs.writeFileSync(p, 'from the web');
    records.ended(BOT, 'news.md', p, call!, 'done');
    // The owner adds a line; then a line of the bot's writes over it.
    fs.writeFileSync(p, 'from the web\nmine');
    expect(keepBeforeCommand([{ argv: ['echo', 'x'], redirects: [{ op: '>', target: 'news.md' }] }] as never, ctx)).toBeNull();
    fs.writeFileSync(p, 'x');
    records.release(BOT, 'news.md');
    const [k] = keptVersions(wmux, BOT, folder);
    expect(restoreVersion(wmux, BOT, folder, k.id, records)).toEqual({ ok: true });
    expect(text('news.md')).toBe('from the web\nmine');
    expect(records.fileMarks(BOT, folder, 'news.md', p)).toBe(true);
    // What cannot be recorded is not written over.
    vi.spyOn(records, 'remember').mockReturnValue(false);
    expect(restoreVersion(wmux, BOT, folder, keptVersions(wmux, BOT, folder)[0].id, records).ok).toBe(false);
    expect(keepBeforeCommand([{ argv: ['echo', 'x'], redirects: [{ op: '>', target: 'news.md' }] }] as never, ctx)).toContain('could not record');
    expect(text('news.md')).toBe('from the web\nmine');
  });

  it('go nowhere else: an id that is none, a link on the way, a changed copy', () => {
    const p = put('a/list.md', 'owner');
    keepOwnersVersion(wmux, BOT, 'a/list.md', p);
    fs.writeFileSync(p, 'new');
    const [k] = keptVersions(wmux, BOT, folder);
    for (const id of ['', '../x', `${k.id}.json`, 'f'.repeat(32) + '-' + 'f'.repeat(32)]) expect(restoreVersion(wmux, BOT, folder, id, records).ok).toBe(false);
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    fs.rmSync(path.join(folder, 'a'), { recursive: true });
    fs.symlinkSync(out, path.join(folder, 'a'), 'junction');
    expect(restoreVersion(wmux, BOT, folder, k.id, records).ok).toBe(false);
    expect(fs.readdirSync(out)).toEqual([]);
    fs.rmSync(path.join(folder, 'a'), { recursive: true });
    fs.writeFileSync(path.join(wmux, 'factory', 'bot-file-copies', BOT, `${k.id}.bin`), 'other');
    expect(restoreVersion(wmux, BOT, folder, k.id, records).ok).toBe(false);
    expect(fs.readdirSync(folder)).toEqual([]);
  });
});

it('dropped files are copied in, none over another', async () => {
  put('a.pdf', 'owner');
  const from = path.join(dir, 'from');
  const drop = [put('a.pdf', 'dropped', from), from, path.join(from, 'gone.pdf')];
  expect(await putFiles(folder, drop)).toEqual({ ok: true, put: ['a-2.pdf'], refused: [{ name: 'from', reason: 'folder', at: 1 }, { name: 'gone.pdf', reason: 'failed', at: 2 }] });
  expect([text('a.pdf'), text('a-2.pdf')]).toEqual(['owner', 'dropped']);
});

it('a drop of more files than fit says which were left out', async () => {
  const many = Array.from({ length: 22 }, (_, i) => put(`f${i}.txt`, 'x', path.join(dir, 'many')));
  const r = await putFiles(folder, many);
  expect([r.put.length, r.refused]).toEqual([20, [{ name: 'f20.txt', reason: 'count', at: 20 }, { name: 'f21.txt', reason: 'count', at: 21 }]]);
});

it('a message\'s photos go in when the app may read them and they are photos', async () => {
  const from = path.join(dir, 'from');
  const photo = put('r1.png', '', from);
  fs.writeFileSync(photo, PNG);
  const paths = [photo, put('notes.png', 'text', from), path.join(from, 'secret.png')];
  const r = await putPhotos(folder, paths, async (p) => (p.endsWith('secret.png') ? null : p));
  expect(r).toEqual({ ok: true, put: ['r1.png'], refused: [{ name: 'notes.png', reason: 'failed', at: 1 }, { name: 'secret.png', reason: 'failed', at: 2 }] });
  // Which one failed is said by its place in the request: a name may be shown another way, or twice.
  vi.spyOn(fs.promises, 'copyFile').mockRejectedValueOnce(new Error('full'));
  const twin = put('b/r1.png', '', from);
  fs.writeFileSync(twin, PNG);
  expect(await putPhotos(folder, [paths[1], photo, twin], async (p) => p)).toMatchObject({ put: ['r1-2.png'], refused: [{ at: 0 }, { at: 1 }] });
});

describe('a research task\'s files', () => {
  const entry = (files: string[], more: Partial<LedgerEntry['dispatch']> = {}): LedgerEntry => ({
    id: 'wtask-1', title: 'Compare: pumps?', status: 'done', updatedAt: new Date(2026, 11, 24, 9).getTime(),
    evidence: { items: files.map((f) => ({ kind: 'artifact', status: 'passed', location: f })) },
    dispatch: { origin: { kind: 'bot', botId: BOT }, preset: 'research', ...more },
  } as unknown as LedgerEntry);
  const to = () => ({ botId: BOT, folder, records });

  it('are copied into a dated folder once, recorded as outside text', async () => {
    const scratch = path.join(dir, 'scratch');
    const files = [put('report.md', 'found', scratch), put('open.command', 'x', scratch), put('AGENTS.md', 'x', scratch)];
    const e = entry([...files, put('elsewhere.md', 'x', dir)]);
    const name = resultsFolderName(e.title, e.updatedAt);
    expect(name).toBe('2026-12-24 Compare- pumps-');
    expect(await keepResearchResults(e, scratch, to())).toEqual({ put: [path.join(name, 'report.md')], done: true });
    expect(fs.readdirSync(path.join(folder, name))).toEqual(['report.md']);
    expect(records.fileMarks(BOT, folder, path.join(name, 'report.md'), path.join(folder, name, 'report.md'))).toBe(true);
    expect(await keepResearchResults(e, scratch, to())).toEqual({ put: [], done: true });
    // Resumed, it wrote another report.
    fs.writeFileSync(files[0], 'found more');
    expect(await keepResearchResults(e, scratch, to())).toEqual({ put: [path.join(name, 'report-2.md')], done: true });
  });

  it('stay out when the task used a signed-in connection', async () => {
    const scratch = path.join(dir, 'scratch');
    expect(await keepResearchResults(entry([put('report.md', 'x', scratch)], { gatewayConnectors: ['mail'] }), scratch, to())).toEqual({ put: [], done: true });
    expect(fs.readdirSync(folder)).toEqual([]);
  });

  it('are marked by content before they are there: a turn that begins during the copy, or the bot deleted, changes nothing', async () => {
    const scratch = path.join(dir, 'scratch');
    const real = fs.promises.copyFile;
    for (const [file, meanwhile] of [['one.md', () => records.settle(BOT, folder)], ['two.md', () => records.forget(BOT)]] as const) {
      const e = entry([put(file, `found ${file}`, scratch)]);
      vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (...a) => { meanwhile(); await real(...a); });
      const rel = (await keepResearchResults(e, scratch, to())).put[0];
      expect(records.fileMarks(BOT, folder, rel, path.join(folder, rel)), file).toBe(true);
    }
  });

  it('get short names, stay within the bot\'s room, and are tried again when a copy fails', async () => {
    const scratch = path.join(dir, 'scratch');
    const long = put(`${'a very long name '.repeat(8)}.md`, 'x', scratch);
    const e = entry([long, put('b.md', 'y', scratch)]);
    const name = resultsFolderName(e.title, e.updatedAt);
    const copy = vi.spyOn(fs.promises, 'copyFile').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }));
    const first = await keepResearchResults(e, scratch, to());
    expect(first).toEqual({ put: [path.join(name, 'b.md')], done: false });
    copy.mockRestore();
    const second = await keepResearchResults(e, scratch, to());
    expect(second.done).toBe(true);
    expect(second.put).toHaveLength(1);
    expect(second.put[0].length).toBeLessThanOrEqual(80);
    // A name taken while it was copied is not taken away.
    const open = fs.promises.open;
    const taken = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...a) => { fs.writeFileSync(String(a[0]), 'owner'); return open(...a); });
    const late = entry([put('late.md', 'z', scratch)]);
    expect((await keepResearchResults(late, scratch, to())).done).toBe(false);
    expect(text(path.join(name, 'late.md'))).toBe('owner');
    taken.mockRestore();
    vi.spyOn(records, 'madeBytes').mockReturnValue(1024 * 1024 * 1024);
    expect(await keepResearchResults(entry([put('c.md', 'w', scratch)]), scratch, to())).toEqual({ put: [], done: true });
  });
});

describe('another try at a research task\'s files', () => {
  const entry = (files: string[]): LedgerEntry => ({
    id: 'wtask-2', title: 'Pumps', status: 'done', updatedAt: new Date(2026, 11, 24, 9).getTime(),
    evidence: { items: files.map((f) => ({ kind: 'artifact', status: 'passed', location: f })) },
    dispatch: { origin: { kind: 'bot', botId: BOT }, preset: 'research' },
  } as unknown as LedgerEntry);
  const full = () => vi.spyOn(fs.promises, 'copyFile').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }));

  it('knows its own numbered copy', async () => {
    const scratch = path.join(dir, 'scratch');
    const e = entry([put('b.md', 'y', scratch), put('report.md', 'found', scratch)]);
    const name = resultsFolderName(e.title, e.updatedAt);
    put(path.join(name, 'report.md'), 'the owner\'s');
    full();
    expect(await keepResearchResults(e, scratch, { botId: BOT, folder, records })).toEqual({ put: [path.join(name, 'report-2.md')], done: false });
    expect(await keepResearchResults(e, scratch, { botId: BOT, folder, records })).toEqual({ put: [path.join(name, 'b.md')], done: true });
    expect(fs.readdirSync(path.join(folder, name)).sort()).toEqual(['b.md', 'report-2.md', 'report.md']);
  });

  it('counts what the first one copied toward the 200 MB', async () => {
    const scratch = path.join(dir, 'scratch');
    const big = (rel: string, fill: string): string => { const p = put(rel, fill, scratch); fs.truncateSync(p, RESULTS_BYTES / 2); return p; };
    const e = entry([big('a.bin', 'a'), big('b.bin', 'b'), big('c.bin', 'c')]);
    full();
    expect(await keepResearchResults(e, scratch, { botId: BOT, folder, records })).toMatchObject({ put: [expect.stringContaining('b.bin'), expect.stringContaining('c.bin')], done: false });
    expect(await keepResearchResults(e, scratch, { botId: BOT, folder, records })).toEqual({ put: [], done: true });
  });

  it('comes while the bots are not read yet, and not for a bot that is gone', async () => {
    const e = entry([]);
    expect(await keepResultsForBot(null, e, dir)).toBe(false);
    expect(await keepResultsForBot({ get: () => null, setFolder: vi.fn() } as never, e, dir)).toBe(true);
  });
});

describe('the place of the work folders', () => {
  const choose = (picked: string, secrets: string[] = []) => chooseRoot(wmux, picked, secrets, [path.join(dir, 'home', 'wmux', 'bots'), ...readRootChoice(wmux).used], '', dir);

  it('is a wmux-bots folder in the picked one; the folder a bot has stays its own', () => {
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const before = ensureBotWorkFolder({ name: 'Old' }, () => true, botWorkRoot(home, '', wmux), botWorkRoots(home, '', wmux));
    const docs = path.join(dir, 'Documents');
    fs.mkdirSync(docs);
    expect(choose(docs)).toEqual({ ok: true, root: path.join(docs, 'wmux-bots') });
    expect(botWorkRoot(home, '', wmux)).toBe(path.join(docs, 'wmux-bots'));
    // Picked again as it is, it is not nested.
    expect(choose(path.join(docs, 'wmux-bots'))).toEqual({ ok: true, root: path.join(docs, 'wmux-bots') });
    const roots = botWorkRoots(home, '', wmux);
    const kept = (before as { path: string }).path;
    expect(ensureBotWorkFolder({ name: 'Old', folder: { path: kept } }, () => true, botWorkRoot(home, '', wmux), roots)).toMatchObject({ ok: true, path: kept });
    const fresh = ensureBotWorkFolder({ name: 'New' }, () => true, botWorkRoot(home, '', wmux), roots) as { path: string };
    expect(fresh.path).toBe(path.join(docs, 'wmux-bots', 'New'));
    // Not in a bot's folder, nor anywhere else in one of the places.
    for (const p of [kept, fresh.path]) expect(choose(p).ok, p).toBe(false);
    // The drive is gone: no empty folder in its stead.
    fs.renameSync(docs, `${docs}-away`);
    for (const bot of [{ name: 'Third' }, { name: 'New', folder: { path: fresh.path } }]) expect(ensureBotWorkFolder(bot, () => true, botWorkRoot(home, '', wmux), roots, readRootChoice(wmux).used)).toMatchObject({ ok: false, reason: expect.stringContaining('is not there') });
    expect(fs.existsSync(docs)).toBe(false);
    fs.renameSync(`${docs}-away`, docs);
    // The default place, picked, is made like any default.
    const byDefault = path.join(home, 'wmux', 'bots');
    expect(choose(byDefault)).toEqual({ ok: true, root: byDefault });
    expect(pickedPlaces(home, '', wmux)).toEqual([path.join(docs, 'wmux-bots')]);
    // Back to the default, the picked place stays one of the bots'.
    expect(resetRoot(wmux, [])).toEqual({ ok: true });
    expect(botWorkRoot(home, '', wmux)).toBe(path.join(home, 'wmux', 'bots'));
    expect(botWorkRoots(home, '', wmux)).toContain(path.join(docs, 'wmux-bots'));
    expect(ensureBotWorkFolder({ name: 'New', folder: { path: fresh.path } }, () => true, botWorkRoot(home, '', wmux), botWorkRoots(home, '', wmux))).toMatchObject({ ok: true });
  });

  it('is not in a repository, by a credential, a link, or gone', () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'sub'));
    const keys = path.join(dir, '.ssh');
    fs.mkdirSync(path.join(keys, 'x'), { recursive: true });
    const linked = path.join(dir, 'linked');
    fs.mkdirSync(linked);
    fs.symlinkSync(folder, path.join(linked, 'wmux-bots'), 'junction');
    for (const p of [repo, path.join(repo, 'sub'), keys, path.join(keys, 'x'), linked, path.join(dir, 'none')]) expect(choose(p, [dir, keys]).ok, p).toBe(false);
    // Nor is the wmux-bots folder in it one.
    const docs = path.join(dir, 'Docs');
    fs.mkdirSync(path.join(docs, 'wmux-bots', '.git'), { recursive: true });
    expect(choose(docs)).toMatchObject({ ok: false, error: expect.stringContaining('repository') });
    expect(readRootChoice(wmux)).toEqual({ root: null, used: [] });
    // The home folder itself is fine: the folder in it is its own.
    expect(choose(dir, [dir, keys]).ok).toBe(true);
  });

  it('that cannot be read makes no folder, rather than one nobody keeps', () => {
    fs.mkdirSync(path.join(wmux, 'factory'), { recursive: true });
    fs.writeFileSync(path.join(wmux, 'factory', 'bot-work-root.json'), '{"version":9}');
    expect(() => botWorkRoots(dir, '', wmux)).toThrow();
    expect(chooseRoot(wmux, dir, [], [], '', dir)).toMatchObject({ ok: false, error: expect.stringContaining('Use default') });
    // A reset that fails leaves it as it is: everybody is still kept out.
    fs.mkdirSync(path.join(wmux, 'factory', 'bot-work-root.json.unreadable'));
    expect(resetRoot(wmux, []).ok).toBe(false);
    expect(() => botWorkRoots(dir, '', wmux)).toThrow();
    fs.rmdirSync(path.join(wmux, 'factory', 'bot-work-root.json.unreadable'));
    // Use default mends it, and keeps the places the bots' folders are in.
    expect(resetRoot(wmux, ['/x/wmux-bots', '/x/wmux-bots'])).toEqual({ ok: true });
    expect(readRootChoice(wmux)).toEqual({ root: null, used: ['/x/wmux-bots'] });
  });
});
