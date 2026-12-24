// @wmux-lane integration -- real files, links and folders on disk
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LedgerEntry } from '../../../shared/ledger';
import { keepOwnersVersion } from '../botFileCopies';
import { BotFileRecords } from '../botFileRecords';
import { keptVersions, putFiles, restoreVersion } from '../botFolderOwner';
import { keepResearchResults, resultsFolderName } from '../botResearchResults';
import { chooseRoot, readRootChoice, resetRoot } from '../botRootChoice';
import { botWorkRoot, botWorkRoots, ensureBotWorkFolder } from '../botWorkFolder';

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
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const put = (rel: string, text: string, root = folder): string => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};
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
  const drop = [put('a.pdf', 'dropped', from), put('p.PNG', 'photo', from), from, path.join(from, 'gone.pdf')];
  expect(await putFiles(folder, drop, { skipPhotos: true })).toEqual({ ok: true, put: ['a-2.pdf'], refused: [{ name: 'from', reason: 'folder' }, { name: 'gone.pdf', reason: 'failed' }] });
  expect([text('a.pdf'), text('a-2.pdf')]).toEqual(['owner', 'dropped']);
});

it('a drop of more files than fit says which were left out', async () => {
  const many = Array.from({ length: 22 }, (_, i) => put(`f${i}.txt`, 'x', path.join(dir, 'many')));
  const r = await putFiles(folder, many);
  expect([r.put.length, r.refused]).toEqual([20, [{ name: 'f20.txt', reason: 'count' }, { name: 'f21.txt', reason: 'count' }]]);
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
    expect(await keepResearchResults(e, scratch, to())).toEqual([path.join(name, 'report.md')]);
    expect(fs.readdirSync(path.join(folder, name))).toEqual(['report.md']);
    expect(records.fileMarks(BOT, folder, path.join(name, 'report.md'), path.join(folder, name, 'report.md'))).toBe(true);
    expect(await keepResearchResults(e, scratch, to())).toEqual([]);
    // Resumed, it wrote another report.
    fs.writeFileSync(files[0], 'found more');
    expect(await keepResearchResults(e, scratch, to())).toEqual([path.join(name, 'report-2.md')]);
  });

  it('stay out when the task used a signed-in connection', async () => {
    const scratch = path.join(dir, 'scratch');
    expect(await keepResearchResults(entry([put('report.md', 'x', scratch)], { gatewayConnectors: ['mail'] }), scratch, to())).toEqual([]);
    expect(fs.readdirSync(folder)).toEqual([]);
  });
});

describe('the place of the work folders', () => {
  const choose = (picked: string, secrets: string[] = []) => chooseRoot(wmux, picked, secrets, '', dir);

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
    // Back to the default, the picked place stays one of the bots'.
    expect(resetRoot(wmux)).toEqual({ ok: true });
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
    expect(readRootChoice(wmux)).toEqual({ root: null, used: [] });
    // The home folder itself is fine: the folder in it is its own.
    expect(choose(dir, [dir, keys]).ok).toBe(true);
  });

  it('that cannot be read makes no folder, rather than one nobody keeps', () => {
    fs.mkdirSync(path.join(wmux, 'factory'), { recursive: true });
    fs.writeFileSync(path.join(wmux, 'factory', 'bot-work-root.json'), '{"version":9}');
    expect(() => botWorkRoots(dir, '', wmux)).toThrow();
    expect(choose(dir).ok).toBe(false);
  });
});
