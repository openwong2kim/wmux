// The files a bot made, from its cards and the record of its work folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BOT_FILES_LIST_MAX } from '../../../shared/botFilesList';
import type { RoomCard } from '../../../shared/room';
import { BotFileRecords } from '../botFileRecords';
import { cardRows, listBotFiles, madeFilePath, readBotFile } from '../botFilesList';

const BOT = 'bot-0000000a';
let dir = '';
let folder = '';
let records: BotFileRecords;

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-files-')));
  folder = path.join(dir, 'Webby');
  fs.mkdirSync(folder);
  records = new BotFileRecords(path.join(dir, 'data'));
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** The bot writes a file, as its tools do. */
function bots(rel: string, content: string): void {
  const abs = path.join(folder, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const call = records.writing(BOT, rel, abs, { outside: false, content, clean: true });
  if (!call) throw new Error('not recorded');
  fs.writeFileSync(abs, content);
  records.ended(BOT, rel, abs, call, 'done');
}
const card = (id: string, at: number, over: Partial<RoomCard> = {}): RoomCard => ({ version: 1, id, seq: at, workspaceId: 'ws', threadId: 'general', kind: 'status', at, actor: { kind: 'bot', workspaceId: 'ws', botId: BOT }, title: id, ...over });
const file = (id: string, name: string, bytes: number) => ({ id: id.repeat(32).slice(0, 32), name, mediaType: 'text/markdown', bytes });
const list = async (cards: RoomCard[] = [], over: Partial<Parameters<typeof listBotFiles>[0]> = {}) => {
  const r = await listBotFiles({ cards: { cards, whole: true }, folder, made: records.made(BOT), copy: () => null, ...over });
  if (!r.ok) throw new Error(r.error);
  return r;
};
const names = (r: Awaited<ReturnType<typeof list>>) => r.rows.map((x) => `${x.ref.kind} ${x.file.name}`);

describe('the list', () => {
  it('holds what the bot made, newest first, and one row for a file that is also on a card', async () => {
    bots('2026-12-18 Printers/report.md', 'twelve bytes');
    bots('notes.md', 'mine');
    const r = await list([card('a', 1, { files: [file('a', 'report.md', 12), file('b', 'chart.md', 5)] })], { copy: () => Buffer.from('twelve bytes') });
    expect(names(r)).toEqual(['folder notes.md', 'card report.md', 'card chart.md']);
    expect(r).not.toHaveProperty('partial');
  });

  it('keeps a file whose namesake on a card has the same size and other words', async () => {
    bots('2026-11/summary.json', '{"month":11}');
    bots('2026-12/summary.json', '{"month":12}');
    const r = await list([card('a', 1, { files: [file('c', 'summary.json', 12)] })], { copy: () => Buffer.from('{"month":11}') });
    expect(r.rows.map((x) => (x.ref.kind === 'folder' ? x.ref.path : x.ref.kind)).sort()).toEqual(['2026-12/summary.json', 'card']);
  });

  it('leaves out what is gone, what somebody else changed, what the owner put there, and a link', async () => {
    for (const f of ['gone.md', 'changed.md', 'swapped.md', 'kept.md']) bots(f, 'text of the bot');
    fs.writeFileSync(path.join(folder, 'owners.md'), 'mine');
    fs.unlinkSync(path.join(folder, 'gone.md'));
    fs.writeFileSync(path.join(folder, 'changed.md'), 'text of the bot, and the owner\'s');
    fs.unlinkSync(path.join(folder, 'swapped.md'));
    // A link to a file takes a privilege on Windows.
    if (process.platform !== 'win32') fs.symlinkSync(path.join(folder, 'owners.md'), path.join(folder, 'swapped.md'));
    expect(names(await list())).toEqual(['folder kept.md']);
  });

  it('has a removed bot\'s cards only, and says when a record could not be read', async () => {
    bots('notes.md', 'mine');
    const cards = [card('a', 1, { files: [file('a', 'report.md', 12)] })];
    expect(names(await list(cards, { folder: null }))).toEqual(['card report.md']);
    expect(await list(cards, { made: null })).toMatchObject({ partial: true });
    expect(await list([], { cards: { cards: [], whole: false } })).toMatchObject({ partial: true });
    // Its drive is away: not the same as no files.
    fs.renameSync(folder, `${folder}-away`);
    expect(await list()).toMatchObject({ rows: [], partial: true });
    expect(await list([], { made: [] })).not.toHaveProperty('partial');
  });

  it('stops at its limit and says there are more', async () => {
    const cards = Array.from({ length: BOT_FILES_LIST_MAX + 1 }, (_, i) => card(`c${i}`, i + 1, { files: [file('a', `${i}.md`, 1)] }));
    const r = await list(cards);
    expect(r.rows).toHaveLength(BOT_FILES_LIST_MAX);
    expect(r).toMatchObject({ more: true });
    expect(r.rows[0].file.name).toBe(`${BOT_FILES_LIST_MAX}.md`);
  });

  it('has a routine\'s last words of each run as a report, and none of its questions', () => {
    const run = (wakeId: string) => ({ routineRun: { routineId: 'r1', wakeId, title: 'Morning report' } });
    const rows = cardRows([
      card('a', 1, { ...run('w1'), body: 'starting' }), card('b', 2, { ...run('w1'), body: 'all quiet' }), card('q', 3, { ...run('w1'), kind: 'question', body: 'may I?' }),
      card('c', 4, { ...run('w2'), body: 'two mails' }), card('d', 5, { body: 'a chat answer' }), card('n', 5, { ...run('w4'), actor: { kind: 'system' }, refs: { botId: BOT }, notice: { code: 'page.nothing' } }), card('e', 6, { ...run('w3'), kind: 'report' }),
    ]);
    expect(rows.map((r) => [r.file.name, r.ref])).toEqual([
      ['Morning report', { kind: 'report', workspaceId: 'ws', cardId: 'b' }], ['Morning report', { kind: 'report', workspaceId: 'ws', cardId: 'c' }], ['Morning report', { kind: 'report', workspaceId: 'ws', cardId: 'e' }]]);
  });
});

describe('one file', () => {
  const none = { card: () => null, path: (rel: string) => madeFilePath(records, BOT, folder, rel) };
  it('of the folder is read by its record only, never through a link or by another way', () => {
    bots('a/report.md', '# Hi');
    fs.writeFileSync(path.join(folder, 'owners.md'), 'mine');
    expect(readBotFile({ kind: 'folder', path: 'a/report.md' }, none)).toMatchObject({ ok: true, text: '# Hi', file: { name: 'report.md', mediaType: 'text/markdown' } });
    for (const rel of ['owners.md', '../secret', 'a/../owners.md', path.join(folder, 'owners.md'), '']) expect(readBotFile({ kind: 'folder', path: rel }, none), rel).toMatchObject({ ok: false });
    fs.renameSync(path.join(folder, 'a'), path.join(dir, 'elsewhere'));
    fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(folder, 'a'), 'junction');
    expect(readBotFile({ kind: 'folder', path: 'a/report.md' }, none)).toMatchObject({ ok: false });
  });
  it('too big to show is told so, with its size', () => {
    bots('big.csv', 'x'.repeat(10 * 1024 * 1024 + 1));
    expect(readBotFile({ kind: 'folder', path: 'big.csv' }, none)).toMatchObject({ ok: true, tooBig: true, file: { bytes: 10 * 1024 * 1024 + 1 } });
  });
  it('that is a report is the card\'s text, of a report only', () => {
    const c = card('a', 1, { body: 'all quiet', routineRun: { routineId: 'r1', wakeId: 'w', title: 'Morning report' } });
    const ref = { kind: 'report' as const, workspaceId: 'ws', cardId: 'a' };
    expect(readBotFile(ref, { ...none, card: () => c })).toMatchObject({ ok: true, text: 'a\n\nall quiet', file: { name: 'Morning report', mediaType: 'text/markdown' } });
    // A link to a message opens in the chat alone: a file has its label.
    expect(readBotFile(ref, { ...none, card: () => ({ ...c, body: 'as said on [2 Dec](wmux:message/c-1)' }) })).toMatchObject({ text: 'a\n\nas said on 2 Dec' });
    expect(readBotFile(ref, { ...none, card: () => ({ ...c, title: 'Hi', body: '## Hi\n\nall quiet' }) })).toMatchObject({ ok: true, text: '## Hi\n\nall quiet' });
    expect(readBotFile(ref, { ...none, card: () => ({ ...c, body: undefined, title: 'All fine' }) })).toMatchObject({ ok: true, text: 'All fine' });
    expect(readBotFile(ref, { ...none, card: () => ({ ...c, routineRun: undefined }) })).toMatchObject({ ok: false });
  });
});
