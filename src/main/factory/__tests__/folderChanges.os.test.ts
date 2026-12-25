// @wmux-lane integration -- real folders, and the real process that changes them
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectedFolder } from '../../../shared/botConnectedFolder';
import { FOLDER_CHANGE_LIMITS, type FolderChangeView } from '../../../shared/botFolderChange';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { BotFileRecords, contentHash } from '../botFileRecords';
import type { BotFilesContext } from '../botFiles';
import { en } from '../../../renderer/i18n/locales/en';
import { APPLIER_MARK, APPLIER_SCRIPT, openApplier } from '../folderApplier';
import { applierStillRuns, FolderChanges, type FolderChangeDeps } from '../folderChanges';

const BOT = 'bot-0000000a';
let dir: string;
let down: string;
let docs: string;
let work: string;
let list: ConnectedFolder[];
let records: BotFileRecords;
let ctx: BotFilesContext;
let trashed: string[];
let may: { wake: string; outside: boolean; routine?: true } | null;
let now: number;

/** The process as it is, but that it looks for what went in the test's own Trash,
 *  never in this computer's. */
const SCRIPT = (): string => {
  const real = '[trashes(q.to),cloudTrashes()]';
  if (!APPLIER_SCRIPT.includes(real)) throw new Error('the process looks elsewhere for the Trash');
  return APPLIER_SCRIPT.replace(real, () => JSON.stringify([[path.join(dir, 'Trash')]]));
};
/** The process, with `at` and more put into it. */
const scripted = (at: string, more = '') => ((id: string) => openApplier(id, SCRIPT().replace('const at=()=>{};', `${more};${at}`))) as typeof openApplier;
/** It is killed at its k-th step on the disk. */
const killedAt = (k: number, more = '') => scripted(`let k=0;const at=()=>{if(k++===${k})process.kill(process.pid,'SIGKILL')};`, more);
const NO_LINKS = "fs.linkSync=()=>{const e=new Error('no links');e.code='ENOTSUP';throw e}";
const make = (over: Partial<FolderChangeDeps> = {}) => new FolderChanges({
  wmuxDir: path.join(dir, 'data'), records, open: (id) => openApplier(id, SCRIPT()), connected: () => list, closed: () => [path.join(dir, 'bots')], workFolder: () => work, enabled: () => true,
  trash: async (p) => { trashed.push(path.basename(p)); fs.unlinkSync(p); }, now: () => now, ...over,
});
const put = (p: string, text = p): string => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
/** Every file below the two folders, with what it holds. */
const tree = (): Record<string, string> => Object.fromEntries([down, docs].flatMap((r) => fs.readdirSync(r, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => [path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'), fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')])).sort());
const proposed = async (c: FolderChanges, steps: unknown[], more: object = {}): Promise<FolderChangeView> => {
  const r = await c.propose({ steps, ...more }, ctx);
  if (!r.ok) throw new Error(r.error);
  return r.change;
};
const free = (c: FolderChanges) => vi.waitFor(() => expect((c as unknown as { busy: Map<string, unknown> }).busy.size).toBe(0), { timeout: 10_000 });

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-change-')));
  [down, docs, work] = ['Downloads', 'Documents', 'bots/Desk'].map((n) => path.join(dir, n));
  for (const d of [down, docs, work, path.join(dir, 'hidden')]) fs.mkdirSync(d, { recursive: true });
  list = [{ path: down, access: 'ask' }, { path: docs, access: 'ask' }];
  records = new BotFileRecords(path.join(dir, 'data'));
  may = { wake: 'w', outside: false };
  ctx = { botId: BOT, wmuxDir: path.join(dir, 'data'), folder: work, hidden: path.join(dir, 'hidden'), records, writes: () => may };
  trashed = [];
  now = 1_000_000;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('a proposal', () => {
  it('changes nothing until the owner approves what they saw, as it was when proposed; Undo takes it back', async () => {
    put(path.join(down, 'bill.pdf'), 'bill');
    put(path.join(work, 'sums.csv'), 'a,1');
    const start = tree();
    const c = make();
    const v = await proposed(c, [{ move: path.join(down, 'bill.pdf'), to: `${path.join(docs, 'Bills', '2026')}/` }, { put: path.join(work, 'sums.csv'), to: path.join(docs, 'Bills', 'sums (Desk).csv') }], { reason: 'You asked\nfor it.' });
    expect(v).toMatchObject({ state: 'pending', outside: false, reason: 'You asked for it.', steps: [{ op: 'move', to: path.join(docs, 'Bills', '2026', 'bill.pdf'), size: 4, done: false }, { op: 'put', from: 'sums.csv' }] });
    expect(tree()).toEqual(start);
    fs.writeFileSync(path.join(work, 'sums.csv'), 'changed after');
    expect(await c.approve(v.id, 'x')).toMatchObject({ ok: false });
    expect(await c.approve(v.id, v.hash)).toMatchObject({ ok: true, change: { state: 'applied', steps: [{ done: true }, { done: true }] } });
    expect(tree()).toEqual({ 'Documents/Bills/2026/bill.pdf': 'bill', 'Documents/Bills/sums (Desk).csv': 'a,1' });
    expect(await c.approve(v.id, v.hash)).toMatchObject({ ok: false });
    await free(c);
    // A new wmux reads the journal, and undoes it.
    const again = make();
    await again.load();
    expect(await again.putBack(v.id)).toMatchObject({ ok: true, change: { state: 'undone' } });
    expect(tree()).toEqual(start);
    expect(trashed).toEqual(['sums (Desk).csv']);
    // The folders it made went with it.
    expect(fs.existsSync(path.join(docs, 'Bills'))).toBe(false);
  });

  it('says whether one waits in or around a folder, and names both ends of a step from its beginning on, also after Undo', async () => {
    const from = put(path.join(down, 'bill.pdf'), 'bill');
    const to = path.join(docs, 'Bills', 'bill.pdf');
    let during: readonly unknown[] = [];
    const c = make();
    const v = await proposed(c, [{ move: from, to }]);
    expect([c.waitsIn(BOT, down), c.waitsIn(BOT, path.join(docs, 'Bills')), c.waitsIn(BOT, path.join(dir, 'elsewhere')), c.waitsIn('bot-0000000b', down)]).toEqual([true, true, false, false]);
    // Nothing was done there yet.
    expect(c.placed()(from)).toEqual([]);
    const save = (c as unknown as { save: (x: { steps: Array<{ status: string }> }) => Promise<void> }).save.bind(c);
    vi.spyOn(c as unknown as { save: typeof save }, 'save').mockImplementation(async (x) => { if (x.steps[0].status === 'doing') during = c.placed()(to); await save(x); });
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'applied' } });
    const one = [{ id: contentHash('bill'), size: 4 }];
    expect([during, c.placed()(from), c.placed()(to), c.waitsIn(BOT, down)]).toEqual([one, one, one, false]);
    await free(c);
    await c.putBack(v.id);
    expect(c.placed()(from)).toEqual(one);
  });

  it('is only for a turn that may write, folders not set to read only, and names that are open there, old and new', async () => {
    const c = make();
    const file = put(path.join(down, 'a.txt'));
    const to = path.join(docs, 'a.txt');
    const why = async (steps: unknown[]) => { const r = await c.propose({ steps }, ctx); return r.ok ? 'ok' : r.error; };
    may = null;
    expect(await why([{ move: file, to }])).not.toBe('ok');
    may = { wake: 'w', outside: false };
    expect(await why([{ move: put(path.join(down, 'my passwords.csv')), to: path.join(docs, 'list.csv') }])).toContain('closed');
    expect(await why([{ move: file, to: path.join(docs, '.zshrc') }])).toContain('closed');
    expect(await why([{ move: file, to: path.join(docs, 'x', 'package.json') }])).toContain('closed');
    expect(await why([{ move: file, to: path.join(dir, 'elsewhere.txt') }])).toContain('not in a connected folder');
    expect(await why([{ move: file, to: `${docs}/../x.txt` }])).toContain('".."');
    expect(await why([{ move: file, to: docs }])).toContain('name a file');
    expect(await why([{ put: path.join(dir, 'data', 'x'), to }])).not.toBe('ok');
    expect(await why([{ move: file, to: path.join(docs, 'a\u202egnp.txt') }])).toContain('invisible');
    expect(await why([{ move: file, to }, { move: put(path.join(down, 'b.txt')), to: path.join(docs, 'A.TXT') }])).toContain('same file');
    expect(await why([{ move: file, to: put(path.join(docs, 'there.txt')) }])).toContain('already');
    expect(await why(Array.from({ length: 51 }, () => ({ move: file, to })))).toContain('1 to 50');
    list = [{ path: down, access: 'read' }, { path: docs, access: 'ask' }];
    expect(await why([{ move: file, to }])).toContain('read only');
    // What is kept out of web searches does not leave for where it is not.
    list = [{ path: down, access: 'ask', noSearch: true }, { path: docs, access: 'ask' }];
    expect(await why([{ move: file, to }])).toContain('web searches');
    list = [{ path: down, access: 'ask', noSearch: true }, { path: docs, access: 'ask', noSearch: true }];
    expect(await why([{ move: file, to }])).toBe('ok');
    expect(fs.readdirSync(path.join(dir, 'data', 'factory', 'folder-changes')).filter((n) => n.startsWith('making'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('never takes a link, a hard link, a folder, a package, a download under way or a file that is open', async () => {
    const c = make();
    const real = put(path.join(down, 'a.txt'));
    fs.symlinkSync(real, path.join(down, 'link.txt'));
    fs.linkSync(put(path.join(down, 'one.txt')), path.join(down, 'two.txt'));
    fs.mkdirSync(path.join(down, 'folder'));
    put(path.join(down, 'Photos.photoslibrary', 'x.jpg'));
    put(path.join(down, 'big.iso.crdownload'));
    put(path.join(down, '~$ices.docx'));
    put(path.join(down, 'prices.docx'));
    fs.symlinkSync(work, path.join(docs, 'away'));
    for (const [name, why] of [['link.txt', 'link'], ['one.txt', 'hard link'], ['folder', 'not a file'], ['Photos.photoslibrary/x.jpg', 'package'], ['big.iso.crdownload', 'downloaded'], ['prices.docx', 'open'], ['none.txt', 'not there']]) {
      expect(await c.propose({ steps: [{ move: path.join(down, name), to: path.join(docs, 'new', 'x.txt') }] }, ctx), name).toMatchObject({ ok: false, error: expect.stringContaining(why) });
    }
    expect(await c.propose({ steps: [{ move: real, to: path.join(docs, 'away', 'x.txt') }] }, ctx)).toMatchObject({ ok: false, error: expect.stringContaining('link') });
  });

  it('what a conversation that read a no-search folder makes goes only where the same rule holds', async () => {
    let noted = false;
    const c = make({ noted: () => noted });
    const step = { put: put(path.join(work, 'a.txt')), to: path.join(docs, 'a.txt') };
    expect(await c.propose({ steps: [step] }, ctx)).toMatchObject({ ok: true });
    noted = true;
    expect(await c.propose({ steps: [step] }, ctx)).toMatchObject({ ok: false, error: expect.stringContaining('web searches') });
    expect(await c.propose({ steps: [{ move: put(path.join(down, 'm.txt')), to: path.join(docs, 'm.txt') }] }, ctx)).toMatchObject({ ok: true });
    list = [list[0], { ...list[1], noSearch: true }];
    expect(await c.propose({ steps: [step] }, ctx)).toMatchObject({ ok: true });
  });

  it('says which names look like one that is there, what runs, what is outside text and what folder is new', async () => {
    list = [{ ...list[0], outside: true }, list[1]];
    put(path.join(docs, 'invoice 1.pdf'));
    const c = make();
    const v = await proposed(c, [
      { move: put(path.join(down, 'x.pdf')), to: path.join(docs, 'inv\u043eice-1.pdf') },
      { move: put(path.join(down, 'tool.dmg')), to: path.join(docs, 'Installers', 'tool.dmg') },
      { put: put(path.join(work, 'invoice 2.pdf')), to: `${docs}/` },
    ]);
    expect(v.steps.map((s) => [s.alike, s.runs, s.outside, s.newFolder])).toEqual([['invoice 1.pdf', false, true, false], [undefined, true, true, true], [undefined, false, false, false]]);
  });

  it('finds a look-alike past the moved file itself, with a capital I, and for a new folder; says when not all names were compared', async () => {
    const c = make();
    const real = put(path.join(docs, 'invoice.pdf'));
    const cyr = 'inv\u043eice.pdf';
    const alike = async (step: object) => (await proposed(c, [step])).steps[0].alike;
    // The real one there has the name the moved one had.
    expect(await alike({ move: put(path.join(down, 'invoice.pdf')), to: path.join(docs, cyr) })).toBe('invoice.pdf');
    // Renamed where it is, it is not like itself, but like the next one.
    expect(await alike({ move: real, to: path.join(docs, cyr) })).toBeUndefined();
    put(path.join(docs, 'Invoice .pdf'));
    expect(await alike({ move: real, to: path.join(docs, cyr) })).toBe('Invoice .pdf');
    put(path.join(docs, 'Italy.txt'));
    const from = put(path.join(work, 'n.txt'));
    expect(await alike({ put: from, to: path.join(docs, 'ltaly.txt') })).toBe('Italy.txt');
    fs.mkdirSync(path.join(docs, 'Taxes'));
    expect(await alike({ put: from, to: path.join(docs, 'T\u0430xes', 'deep', 'n.txt') })).toBe('Taxes');
    (c as unknown as { deps: FolderChangeDeps }).deps.open = ((id: string) => openApplier(id, SCRIPT().replace('NAMES=5000', 'NAMES=2'))) as typeof openApplier;
    expect((await proposed(c, [{ put: from, to: path.join(docs, 'other.txt') }])).steps[0].moreNames).toBe(true);
  });

  it('tells the bot once what became of it, the same wake again the same, and says of one nobody saw that it ended', async () => {
    const c = make();
    const steps = [{ put: put(path.join(work, 'a.txt')), to: path.join(docs, 'a.txt') }];
    const v = await proposed(c, steps);
    expect(c.outcomes(BOT, 'w1')).toEqual([]);
    await c.approve(v.id, v.hash);
    await free(c);
    for (const wake of ['w1', 'w1']) expect(c.outcomes(BOT, wake).map((o) => o.state)).toEqual(['applied']);
    expect([c.outcomes(BOT, 'w2'), c.outcomes('bot-0000000b', 'w2')]).toEqual([[], []]);
    await c.putBack(v.id);
    expect(c.outcomes(BOT, 'w3').map((o) => o.state)).toEqual(['undone']);
    const w = await proposed(c, steps);
    await c.withdraw(w.id, 'no-card');
    expect(c.get(w.id)).toMatchObject({ state: 'expired', message: 'its card could not be shown to you' });
  });

  it('in a conversation with outside text makes nothing that runs, but sorts installers as they are', async () => {
    may = { wake: 'w', outside: true };
    const c = make();
    const dmg = put(path.join(down, 'tool.dmg'));
    expect(await c.propose({ steps: [{ put: put(path.join(work, 'x.txt')), to: path.join(docs, 'x.html') }] }, ctx)).toMatchObject({ ok: false, error: expect.stringContaining('double click') });
    expect(await c.propose({ steps: [{ move: put(path.join(down, 'n.txt')), to: path.join(docs, 'n.command') }] }, ctx)).toMatchObject({ ok: false });
    expect(await c.propose({ steps: [{ move: put(path.join(down, 'notes.md')), to: path.join(docs, 'AGENTS.md') }] }, ctx)).toMatchObject({ ok: false, error: expect.stringContaining('agent') });
    expect(await c.propose({ steps: [{ move: dmg, to: `${path.join(docs, 'Installers', 'Mac', 'Old')}/` }] }, ctx)).toMatchObject({ ok: true, change: { outside: true, why: 'text' } });
    const one = [{ put: path.join(work, 'x.txt'), to: path.join(docs, 'y.txt') }];
    for (const [is, why] of [[{ outside: false, routine: true }, 'routine'], [{ outside: true, routine: true }, 'both'], [{ outside: false }, undefined]] as const) {
      may = { wake: 'w', ...is };
      expect((await proposed(c, one)).why).toBe(why);
    }
  });

  it('carries outside text along, by content and by place, before the file is there', async () => {
    list = [{ path: down, access: 'ask', outside: true }, { path: docs, access: 'ask' }];
    const marked = put(path.join(work, 'mine.md'), 'from the web');
    const w = records.writing(BOT, 'mine.md', marked, { outside: true, content: 'from the web' });
    if (!w) throw new Error('not recorded');
    records.ended(BOT, 'mine.md', marked, w, 'done');
    // The owner added a line: known by its path in the work folder alone.
    fs.appendFileSync(marked, '\nand mine');
    const c = make();
    const v = await proposed(c, [{ move: put(path.join(down, 'web.md')), to: path.join(docs, 'web.md') }, { put: marked, to: path.join(docs, 'mine.md') }, { put: put(path.join(work, 'own.md')), to: path.join(docs, 'own.md') }]);
    expect(records.placedOutside(path.join(docs, 'web.md'))).toBe(false);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ ok: true });
    for (const n of ['web.md', 'mine.md']) {
      fs.appendFileSync(path.join(docs, n), 'more');
      expect(new BotFileRecords(path.join(dir, 'data')).placedOutside(path.join(docs, n)), n).toBe(true);
    }
    expect([records.placedOutside(docs, true), records.placedOutside(path.join(docs, 'own.md'))]).toEqual([true, false]);
  });

  it('is refused whole when anything changed since, and again when a folder was disconnected', async () => {
    const c = make();
    const [a, b] = [put(path.join(down, 'a.txt')), put(path.join(down, 'b.txt'))];
    const steps = [{ move: a, to: path.join(docs, 'a.txt') }, { move: b, to: path.join(docs, 'b.txt') }];
    const one = await proposed(c, steps);
    fs.appendFileSync(b, '!');
    const start = tree();
    expect(await c.approve(one.id, one.hash)).toMatchObject({ ok: true, change: { state: 'refused', message: expect.stringContaining('changed since') } });
    await free(c);
    const two = await proposed(c, steps);
    put(path.join(docs, 'b.txt'), 'the owner\'s');
    expect(await c.approve(two.id, two.hash)).toMatchObject({ change: { state: 'refused', message: expect.stringContaining('already') } });
    fs.unlinkSync(path.join(docs, 'b.txt'));
    await free(c);
    const three = await proposed(c, steps);
    list = [list[0]];
    expect(await c.approve(three.id, three.hash)).toMatchObject({ change: { state: 'refused' } });
    expect(tree()).toEqual(start);
  });

  it('gives way to a newer one; denied, a week old, with the bot gone or the folder disconnected, it ends and its files go', async () => {
    const c = make();
    const from = put(path.join(work, 'a.txt'));
    const propose = () => proposed(c, [{ put: from, to: path.join(docs, 'a.txt') }]);
    const frozen = (v: FolderChangeView) => fs.existsSync(path.join(dir, 'data', 'factory', 'folder-changes', v.id, 'new'));
    const first = await propose();
    const second = await propose();
    expect([c.get(first.id)?.state, frozen(first), c.get(second.id)?.state, frozen(second)]).toEqual(['replaced', false, 'pending', true]);
    await c.deny(second.id);
    const third = await propose();
    await c.forget(BOT);
    const fourth = await propose();
    list = [list[0], { ...list[1], access: 'read' }];
    await c.folderClosed(BOT);
    list = [list[0], { ...list[1], access: 'ask' }];
    const fifth = await propose();
    now += FOLDER_CHANGE_LIMITS.PENDING_MS;
    expect(await c.approve(fifth.id, fifth.hash)).toMatchObject({ change: { state: 'expired' } });
    expect([second, third, fourth, fifth].map((v) => [c.get(v.id)?.state, frozen(v)])).toEqual([['denied', false], ['expired', false], ['expired', false], ['expired', false]]);
    now += FOLDER_CHANGE_LIMITS.KEEP_MS;
    await c.prune();
    expect([c.list(), fs.readdirSync(path.join(dir, 'data', 'factory', 'folder-changes'))]).toEqual([[], []]);
  });
});

describe('killed at any step', () => {
  // A move, a move into new folders, a new file, and what is there already.
  const setUp = async (c: FolderChanges) => {
    put(path.join(down, 'one.txt'), '1');
    put(path.join(down, 'two.txt'), '2');
    put(path.join(work, 'new.txt'), 'n');
    put(path.join(docs, 'there.txt'), 't');
    return proposed(c, [{ move: path.join(down, 'one.txt'), to: path.join(docs, 'one.txt') }, { put: path.join(work, 'new.txt'), to: path.join(docs, 'in', 'new.txt') }, { move: path.join(down, 'two.txt'), to: path.join(docs, 'deep', 'er', 'two.txt') }]);
  };
  const DONE = { 'Documents/deep/er/two.txt': '2', 'Documents/in/new.txt': 'n', 'Documents/one.txt': '1', 'Documents/there.txt': 't' };
  const START = { 'Documents/there.txt': 't', 'Downloads/one.txt': '1', 'Downloads/two.txt': '2' };

  it.each([['with links', ''], ['without links', NO_LINKS]])('a new wmux finishes it, or puts it back (%s)', async (_name, more) => {
    let points = 0;
    for (let k = 0; ; k++) {
      let ended = 0;
      for (const way of ['finish', 'putBack'] as const) {
        for (const d of [down, docs, path.join(dir, 'data')]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); }
        records = new BotFileRecords(path.join(dir, 'data'));
        const c = make({ open: scripted('const at=()=>{};', more) });
        const v = await setUp(c);
        (c as unknown as { deps: FolderChangeDeps }).deps.open = killedAt(k, more);
        const r = await c.approve(v.id, v.hash);
        await free(c);
        if (r.ok && r.change.state === 'applied') { ended++; continue; }
        const again = make({ open: scripted('const at=()=>{};', more) });
        await again.load();
        expect(again.get(v.id)?.state, `${k}`).toBe('stopped');
        expect(await again[way](v.id), `${way} after ${k}`).toMatchObject({ ok: true, change: { state: way === 'finish' ? 'applied' : 'undone' } });
        expect(tree(), `${way} after ${k}`).toEqual(way === 'finish' ? DONE : START);
        await free(again);
      }
      if (ended > 0) break;
      points++;
    }
    expect(points).toBeGreaterThan(more ? 14 : 12);
  }, 180_000);

  it('an Undo that was killed goes on as Put back, with and without links', async () => {
    for (const more of ['', NO_LINKS]) {
      for (let k = 0; ; k++) {
        for (const d of [down, docs, path.join(dir, 'data')]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); }
        records = new BotFileRecords(path.join(dir, 'data'));
        const c = make({ open: scripted('const at=()=>{};', more) });
        const v = await setUp(c);
        await c.approve(v.id, v.hash);
        await free(c);
        (c as unknown as { deps: FolderChangeDeps }).deps.open = killedAt(k, more);
        const r = await c.putBack(v.id);
        await free(c);
        const whole = r.ok && r.change.state === 'undone' && !r.change.message;
        if (!whole || k === 0) {
          const again = make({ open: scripted('const at=()=>{};', more) });
          await again.load();
          expect(await again.finish(v.id)).toMatchObject({ ok: false });
          if (again.get(v.id)?.state === 'stopped') expect(await again.putBack(v.id), `${k}`).toMatchObject({ ok: true, change: { state: 'undone' } });
          await free(again);
        }
        expect(tree(), `${more ? 'no links ' : ''}${k}`).toEqual(START);
        if (whole) break;
      }
    }
  }, 180_000);
});

describe('the owner\'s own save', () => {
  /** An editor that writes beside the file and renames over it. */
  const saves = (p: string) => `const n=${JSON.stringify(`${p}.sav`)};fs.writeFileSync(n,'newer');fs.renameSync(n,${JSON.stringify(p)});`;
  const kill = (k: number) => `if(k++===${k})process.kill(process.pid,'SIGKILL');`;

  it('over a file that is being moved is never lost, killed at any step or not', async () => {
    const from = path.join(down, 'a.txt');
    for (let k = -1; k < 12; k++) {
      put(from, 'a');
      const c = make();
      const v = await proposed(c, [{ move: from, to: path.join(docs, 'a.txt') }]);
      (c as unknown as { deps: FolderChangeDeps }).deps.open = scripted(`let k=0;const at=(name,after)=>{if(name==='link'&&after){${saves(from)}}${kill(k)}};`);
      expect(await c.approve(v.id, v.hash), `${k}`).toMatchObject({ change: { state: 'stopped' } });
      await free(c);
      const again = make();
      await again.load();
      await again[k % 2 ? 'finish' : 'putBack'](v.id);
      await free(again);
      // Killed before the link, there was no save.
      expect(fs.readFileSync(from, 'utf8'), `${k}`).toBe(k === 0 ? 'a' : 'newer');
      expect(fs.readdirSync(down)).toEqual(['a.txt']);
      for (const d of [docs, path.join(dir, 'data')]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); }
      records = new BotFileRecords(path.join(dir, 'data'));
    }
  }, 60_000);

  it('after a crash between the two names is not lost either', async () => {
    const from = put(path.join(down, 'a.txt'), 'a');
    const c = make();
    const v = await proposed(c, [{ move: from, to: path.join(docs, 'a.txt') }]);
    (c as unknown as { deps: FolderChangeDeps }).deps.open = scripted("const at=(n,w)=>{if(n==='link'&&w)process.kill(process.pid,'SIGKILL')};");
    await c.approve(v.id, v.hash);
    await free(c);
    fs.writeFileSync(`${from}.sav`, 'newer');
    fs.renameSync(`${from}.sav`, from);
    (c as unknown as { deps: FolderChangeDeps }).deps.open = (id) => openApplier(id, SCRIPT());
    for (const way of ['finish', 'putBack'] as const) {
      await c[way](v.id);
      await free(c);
      expect(tree()).toEqual({ 'Downloads/a.txt': 'newer', 'Documents/a.txt': 'a' });
    }
  });

  it.each([['with links', ''], ['without links', NO_LINKS]])('over a new file that an Undo copies out is never lost (%s)', async (_n, more) => {
    const to = path.join(docs, 'n.txt');
    for (let k = -1; k < 10; k++) {
      const c = make({ trash: async () => { throw new Error('no Trash'); }, open: scripted('const at=()=>{};', more) });
      const v = await proposed(c, [{ put: put(path.join(work, 'n.txt'), 'n'), to }]);
      await c.approve(v.id, v.hash);
      await free(c);
      (c as unknown as { deps: FolderChangeDeps }).deps.open = scripted(`let k=0;const at=(name,after)=>{if(name==='copy-out'&&after){${saves(to)}}${kill(k)}};`, more);
      await c.putBack(v.id);
      await free(c);
      const again = make({ trash: async () => { throw new Error('no Trash'); }, open: scripted('const at=()=>{};', more) });
      await again.load();
      await again.putBack(v.id);
      await free(again);
      // The first two are at the copy that is kept, before anybody saved.
      expect(tree(), `${k}`).toEqual(k >= 0 && k <= 2 ? {} : { 'Documents/n.txt': 'newer' });
      for (const d of [docs, path.join(dir, 'data')]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); }
      records = new BotFileRecords(path.join(dir, 'data'));
    }
  }, 60_000);

  it('a disk that fails, but did it, keeps one whole file; one that did nothing keeps the source alone', async () => {
    const from = put(path.join(down, 'a.txt'), 'a');
    const to = path.join(docs, 'a.txt');
    for (const [did, code] of [[true, 'EIO'], [false, 'EPERM']] as const) {
      const c = make();
      const v = await proposed(c, [{ move: from, to }]);
      (c as unknown as { deps: FolderChangeDeps }).deps.open = scripted('const at=()=>{};', `const mv=fs.renameSync;fs.renameSync=(a,b)=>{if(a===${JSON.stringify(from)}){if(${did})mv(a,b);const e=new Error('x');e.code='${code}';throw e}mv(a,b)}`);
      expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped' } });
      await free(c);
      expect([fs.existsSync(from), fs.existsSync(to)]).toEqual([!did, did]);
      (c as unknown as { deps: FolderChangeDeps }).deps.open = (id) => openApplier(id, SCRIPT());
      expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'undone' } });
      expect(tree()).toEqual({ 'Downloads/a.txt': 'a' });
      await free(c);
    }
  });

  it('a full disk leaves no empty file under the new name', async () => {
    const c = make({ open: scripted('const at=()=>{};', `${NO_LINKS};const w=fs.writeFileSync;fs.writeFileSync=(f,...a)=>{if(typeof f==='number'){const e=new Error('full');e.code='ENOSPC';throw e}w(f,...a)}`) });
    const v = await proposed(c, [{ move: put(path.join(down, 'a.txt'), 'a'), to: path.join(docs, 'a.txt') }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped', message: expect.stringContaining('full') } });
    expect(tree()).toEqual({ 'Downloads/a.txt': 'a' });
  });
});

describe('what changes while the owner decides', () => {
  it('denied, replaced, or let go of while it is looked at, nothing is done', async () => {
    const from = put(path.join(down, 'a.txt'), 'a');
    const start = tree();
    for (const [state, end] of [
      ['denied', (c: FolderChanges, id: string) => c.deny(id)],
      ['expired', (c: FolderChanges) => c.forget(BOT)],
      ['replaced', (c: FolderChanges) => proposed(c, [{ move: from, to: path.join(docs, 'b.txt') }])],
    ] as const) {
      const c = make();
      const v = await proposed(c, [{ move: from, to: path.join(docs, 'a.txt') }]);
      let once = false;
      (c as unknown as { deps: FolderChangeDeps }).deps.open = ((id: string) => {
        const a = openApplier(id);
        return { ...a, ask: async (m: Parameters<typeof a.ask>[0]) => { const r = await a.ask(m); if (m.cmd === 'check' && !once) { once = true; await end(c, v.id); } return r; } };
      }) as typeof openApplier;
      expect(await c.approve(v.id, v.hash)).toMatchObject({ ok: true, change: { state } });
      await free(c);
      expect(tree()).toEqual(start);
      const again = make();
      await again.load();
      expect(again.get(v.id)?.state).toBe(state);
    }
  });

  it('rules the owner set since count: outside text, and a folder inside it with its own', async () => {
    const c = make();
    put(path.join(docs, 'in', 'x.txt'));
    const v = await proposed(c, [{ move: put(path.join(down, 'a.txt')), to: path.join(docs, 'in', 'a.txt') }]);
    list = [...list, { path: path.join(docs, 'in'), access: 'read' }];
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'refused', message: expect.stringContaining('changed since') } });
    list = list.slice(0, 2);
    await free(c);
    const w = await proposed(c, [{ move: path.join(down, 'a.txt'), to: path.join(docs, 'AGENTS.md') }]);
    const z = await proposed(c, [{ move: path.join(down, 'a.txt'), to: path.join(docs, 'z.txt') }]);
    expect(c.get(w.id)?.state).toBe('replaced');
    list = [{ ...list[0], outside: true }, list[1]];
    expect(await c.propose({ steps: [{ move: path.join(down, 'a.txt'), to: path.join(docs, 'AGENTS.md') }] }, ctx)).toMatchObject({ ok: false });
    expect(await c.approve(z.id, z.hash)).toMatchObject({ change: { state: 'applied' } });
    expect(records.placedOutside(path.join(docs, 'z.txt'))).toBe(true);
    // Back at its old place it is known there, before it is there.
    await free(c);
    const place = vi.spyOn(records, 'placeOutside').mockReturnValueOnce(false);
    expect(await c.putBack(z.id)).toMatchObject({ change: { state: 'applied', steps: [{ why: expect.stringContaining('records') }] } });
    expect(fs.existsSync(path.join(docs, 'z.txt'))).toBe(true);
    place.mockRestore();
    await free(c);
    expect(await c.putBack(z.id)).toMatchObject({ change: { state: 'undone' } });
    expect(records.placedOutside(path.join(down, 'a.txt'))).toBe(true);
  });

  it('a folder and a path in it spelled with other forms of the same letters meet', async () => {
    const [nfd, nfc] = ['NFD', 'NFC'].map((f) => path.join(dir, '\ud55c\uae00 \uc790\ub8cc'.normalize(f)));
    for (const [root, given] of [[nfd, nfc], [nfc, nfd]]) {
      const c = make();
      fs.mkdirSync(root);
      list = [{ path: down, access: 'ask' }, { path: root, access: 'ask' }];
      const v = await proposed(c, [{ move: put(path.join(down, 'a.txt'), 'a'), to: path.join(given, '2026', 'a.txt') }]);
      expect(v.steps[0].to).toBe(path.join(root, '2026', 'a.txt'));
      await c.approve(v.id, v.hash);
      expect(fs.readFileSync(path.join(root, '2026', 'a.txt'), 'utf8')).toBe('a');
      await free(c);
      fs.rmSync(root, { recursive: true });
    }
  });

  it('keeps the newest ended ones of a bot only', async () => {
    const c = make();
    const from = put(path.join(work, 'a.txt'));
    for (let i = 0; i < 53; i++) {
      now += 1;
      await c.deny((await proposed(c, [{ put: from, to: path.join(docs, `${i}.txt`) }])).id);
    }
    await c.prune();
    expect(c.list().map((v) => path.basename(v.steps[0].to)).slice(-1)).toEqual(['3.txt']);
    expect(c.list()).toHaveLength(50);
  }, 60_000);
});

describe('at work', () => {
  it('without links, a name somebody takes meanwhile is not overwritten, and a file of theirs is not taken for the reserved one', async () => {
    const from = put(path.join(down, 'a.txt'), 'a');
    const to = path.join(docs, 'a.txt');
    // Between the look and the reserving; then between the reserving and the move.
    for (const [when, theirs] of [["n==='link'&&w===0", 'theirs'], ["n==='reserve'&&w===1", '']] as const) {
      const c = make({ open: scripted(`const at=()=>{};`, NO_LINKS) });
      const v = await proposed(c, [{ move: from, to }]);
      (c as unknown as { deps: FolderChangeDeps }).deps.open = scripted(`const at=(n,w)=>{if(${when}&&!fs.existsSync(${JSON.stringify(path.join(dir, 'once'))})){fs.writeFileSync(${JSON.stringify(path.join(dir, 'once'))},'');fs.rmSync(${JSON.stringify(to)},{force:true});fs.writeFileSync(${JSON.stringify(to)},${JSON.stringify(theirs)})}};`, NO_LINKS);
      const r = await c.approve(v.id, v.hash);
      // Once the name is known to be ours, the one instant before the rename is left.
      if (when.includes('link')) {
        expect(r).toMatchObject({ change: { state: 'stopped', message: expect.stringContaining('already') } });
        expect([fs.readFileSync(to, 'utf8'), fs.readFileSync(from, 'utf8')]).toEqual(['theirs', 'a']);
      } else {
        expect(r).toMatchObject({ change: { state: 'stopped' } });
        expect([fs.readFileSync(to, 'utf8'), fs.readFileSync(from, 'utf8')]).toEqual(['', 'a']);
      }
      await free(c);
      fs.rmSync(to, { force: true });
      fs.rmSync(path.join(dir, 'once'), { force: true });
      if (!fs.existsSync(from)) fs.writeFileSync(from, 'a');
    }
  });

  it('never two in one folder, nor in one inside it; a stopped one is ended first', async () => {
    list = [{ path: down, access: 'ask' }, { path: docs, access: 'ask' }];
    const slow = `const at=()=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,150)};`;
    const c = make();
    const one = await proposed(c, [{ move: put(path.join(down, 'a.txt')), to: path.join(docs, 'a.txt') }]);
    const other = await c.propose({ steps: [{ put: put(path.join(work, 'b.txt')), to: path.join(docs, 'b.txt') }] }, { ...ctx, botId: 'bot-0000000b' });
    if (!other.ok) throw new Error(other.error);
    (c as unknown as { deps: FolderChangeDeps }).deps.open = scripted(slow);
    const running = c.approve(one.id, one.hash);
    expect(await c.approve(other.change.id, other.change.hash)).toMatchObject({ ok: false, error: expect.stringContaining('another change') });
    expect(await running).toMatchObject({ change: { state: 'applied' } });
    await free(c);
    expect(await c.approve(other.change.id, other.change.hash)).toMatchObject({ change: { state: 'applied' } });
    await free(c);
    (c as unknown as { deps: FolderChangeDeps }).deps.open = (id) => openApplier(id, SCRIPT());
    const half = await proposed(c, [{ move: put(path.join(down, 'c.txt')), to: path.join(docs, 'c.txt') }]);
    const next = await c.propose({ steps: [{ put: path.join(work, 'b.txt'), to: path.join(docs, 'd.txt') }] }, { ...ctx, botId: 'bot-0000000b' });
    if (!next.ok) throw new Error(next.error);
    (c as unknown as { deps: FolderChangeDeps }).deps.open = killedAt(0);
    expect(await c.approve(half.id, half.hash)).toMatchObject({ change: { state: 'stopped' } });
    await free(c);
    expect(await c.approve(next.change.id, next.change.hash)).toMatchObject({ ok: false, error: expect.stringContaining('half way') });
  });

  it.skipIf(process.platform === 'win32')('a process that does not answer is given up on, and nothing else starts there before it is really over', async () => {
    const c = make();
    const v = await proposed(c, [{ move: put(path.join(down, 'a.txt'), 'a'), to: path.join(docs, 'a.txt') }]);
    let let_go = (): void => undefined;
    const held = new Promise<void>((resolve) => { let_go = resolve; });
    // Killed, a process stuck in the disk is not gone yet: `gone` waits.
    (c as unknown as { deps: FolderChangeDeps }).deps.open = ((id: string) => {
      const a = openApplier(id, SCRIPT().replace('const at=()=>{};', "const at=(n,w)=>{if(n==='link'&&w===1)process.kill(process.pid,'SIGSTOP')};"));
      return { ...a, ask: (m: Parameters<typeof a.ask>[0]) => a.ask(m, m.cmd === 'do' ? 700 : 5_000), gone: a.gone.then(() => held) };
    }) as typeof openApplier;
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped', message: expect.stringContaining('does not answer') } });
    for (const way of ['finish', 'putBack'] as const) expect(await c[way](v.id)).toMatchObject({ ok: false, error: expect.stringContaining('another change') });
    let_go();
    await free(c);
    (c as unknown as { deps: FolderChangeDeps }).deps.open = (id) => openApplier(id, SCRIPT());
    expect(await c.finish(v.id)).toMatchObject({ change: { state: 'applied' } });
    expect(tree()).toEqual({ 'Documents/a.txt': 'a' });
  });

  it('one of an earlier wmux that still runs holds the folder', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', APPLIER_MARK, 'chg-00000000000000aa'], { stdio: 'ignore' });
    try {
      await vi.waitFor(async () => expect(await applierStillRuns(child.pid!, 'chg-00000000000000aa')).toBe(true), { timeout: 10_000 });
      if (process.platform !== 'win32') expect(await applierStillRuns(process.pid, 'chg-00000000000000aa')).toBe(false);
    } finally {
      const over = new Promise((r) => child.on('close', r));
      child.kill('SIGKILL');
      await over;
    }
    expect(await applierStillRuns(child.pid!, 'chg-00000000000000aa')).toBe(false);
    const c = make({ stillRuns: async () => true });
    const a = await proposed(c, [{ move: put(path.join(down, 'a.txt')), to: path.join(docs, 'a.txt') }]);
    await c.approve(a.id, a.hash);
    await free(c);
    expect(await c.putBack(a.id)).toMatchObject({ ok: false, error: expect.stringContaining('waits for the drive') });
  });

  it('ends with main: its input closed, it does nothing more', async () => {
    const a = openApplier('chg-00000000000000bb');
    expect(await a.ask({ cmd: 'open', roots: [down] })).toEqual({ ok: true });
    a.close();
    await a.gone;
    expect(await a.ask({ cmd: 'open', roots: [down] })).toMatchObject({ ok: false });
  });

  it('Undo leaves what the owner changed, and says so; without a Trash a new file goes to the bot\'s folder', async () => {
    const c = make({ trash: async () => { throw new Error('no Trash'); } });
    const v = await proposed(c, [{ move: put(path.join(down, 'a.txt'), 'a'), to: path.join(docs, 'a.txt') }, { put: put(path.join(work, 'n.txt'), 'n'), to: path.join(docs, 'n.txt') }, { put: put(path.join(work, 'm.txt'), 'm'), to: path.join(docs, 'm.txt') }]);
    await c.approve(v.id, v.hash);
    await free(c);
    fs.appendFileSync(path.join(docs, 'n.txt'), ' and the owner\'s');
    // Also with the folder disconnected since.
    list = [];
    const r = await c.putBack(v.id);
    expect(r).toMatchObject({ change: { state: 'applied', message: '1 of 3 could not be put back', steps: [{ done: false }, { done: true, why: expect.stringContaining('changed since') }, { done: false }] } });
    expect(tree()).toEqual({ 'Documents/n.txt': 'n and the owner\'s', 'Downloads/a.txt': 'a' });
    expect(fs.readdirSync(work).length).toBe(3);
    // The rest can be taken back later, here once the file is as it was.
    await free(c);
    fs.writeFileSync(path.join(docs, 'n.txt'), 'n');
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'undone' } });
    expect(tree()).toEqual({ 'Downloads/a.txt': 'a' });
  });

  /** A Trash that gives what goes there a name of its own, as systems do, and
   *  the process looking for it there. */
  const withTrash = (over: Partial<FolderChangeDeps> = {}, at = 'const at=()=>{};', more = (script: string) => script) => {
    const bin = path.join(dir, 'Trash');
    fs.mkdirSync(bin, { recursive: true });
    const script = more(SCRIPT().replace('const at=()=>{};', () => at));
    const c = make({ trashHere: true, open: ((id: string) => openApplier(id, script)) as typeof openApplier, trash: async (p, before) => { await before(); trashed.push(path.basename(p)); fs.renameSync(p, path.join(bin, `${path.parse(p).name} 2${path.extname(p)}`)); }, ...over });
    return { c, bin };
  };

  it('puts what the card showed into the Trash, only after the approval, and Undo takes it out again', async () => {
    const { c, bin } = withTrash();
    const old = put(path.join(down, 'sub', 'old.txt'), 'old');
    put(path.join(down, 'keep.txt'), 'keep');
    const start = tree();
    const v = await proposed(c, [{ trash: old }, { move: path.join(down, 'keep.txt'), to: path.join(docs, 'keep.txt') }]);
    expect(v.steps[1]).toMatchObject({ op: 'trash', from: old, to: old, size: 3, runs: false, done: false });
    expect([tree(), trashed]).toEqual([start, []]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'applied' } });
    expect([tree(), trashed, fs.readdirSync(bin)]).toEqual([{ 'Documents/keep.txt': 'keep' }, ['old.txt'], ['old 2.txt']]);
    await free(c);
    fs.rmdirSync(path.join(down, 'sub'));
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'undone' } });
    expect([tree(), fs.readdirSync(bin)]).toEqual([start, []]);
  });

  it('gives each reason with its code, kept over a restart, and every code of the store has words in the owner\'s window', async () => {
    const { c } = withTrash({ trash: async () => { throw new Error('no Trash'); } });
    const file = put(path.join(down, 'a.txt'), 'a');
    const v = await proposed(c, [{ trash: file }]);
    await c.approve(v.id, v.hash);
    await free(c);
    const again = withTrash().c;
    await again.load();
    expect(again.get(v.id)).toMatchObject({ message: expect.stringContaining('nothing was deleted'), messageCode: { code: 'no-trash', at: 'a.txt' }, steps: [{ whyCode: { code: 'no-trash' } }] });
    expect(await again.approve(v.id, v.hash)).toMatchObject({ ok: false, code: 'not-waiting' });
    const store = fs.readFileSync(path.join(process.cwd(), 'src/main/factory/folderChanges.ts'), 'utf8');
    const list = store.slice(store.indexOf('const REASONS'), store.indexOf('interface Reason '));
    const codes = [...list.matchAll(/^ {2}'?([\w-]+)'?: /gm)].map((m) => m[1]).filter((k) => !['EACCES', 'EPERM'].includes(k));
    expect(codes.length).toBeGreaterThan(40);
    expect(codes.filter((k) => !(`room.folderChange.why.${k}` in en))).toEqual([]);
    const card = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/Room/FolderChange.tsx'), 'utf8');
    expect(codes.filter((k) => !card.includes(`'${k}'`))).toEqual([]);
  });

  it('takes no folder, no closed or read-only place, nothing changed since the card, and nothing the owner denied', async () => {
    const { c } = withTrash();
    const file = put(path.join(down, 'a.txt'), 'a');
    fs.mkdirSync(path.join(down, 'folder'));
    const why = async (step: unknown) => { const r = await c.propose({ steps: [step] }, ctx); return r.ok ? 'ok' : r.error; };
    expect(await why({ trash: path.join(down, 'folder') })).toContain('not a file');
    expect(await why({ trash: down })).toContain('name a file');
    expect(await why({ trash: put(path.join(down, 'my passwords.csv')) })).toContain('closed');
    expect(await why({ trash: path.join(dir, 'elsewhere.txt') })).toContain('not in a connected folder');
    expect(await why({ trash: file, to: path.join(docs, 'a.txt') })).toContain('trash alone');
    expect(await why({ trash: file, move: file, to: path.join(docs, 'a.txt') })).toContain('trash alone');
    list = [{ path: down, access: 'read' }, { path: docs, access: 'ask' }];
    expect(await why({ trash: file })).toContain('read only');
    list = [{ path: down, access: 'ask' }, { path: docs, access: 'ask' }];
    const denied = await proposed(c, [{ trash: file }]);
    await c.deny(denied.id);
    const v = await proposed(c, [{ trash: file }]);
    fs.writeFileSync(file, 'the owner worked on it');
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'refused' } });
    expect([trashed, fs.readFileSync(file, 'utf8')]).toEqual([[], 'the owner worked on it']);
  });

  it('where there is no Trash the file stays and that is said; nothing is deleted', async () => {
    const { c } = withTrash({ trash: async () => { throw new Error('no Trash'); } });
    const file = put(path.join(down, 'a.txt'), 'a');
    const v = await proposed(c, [{ trash: file }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped', message: expect.stringContaining('nothing was deleted') } });
    expect(fs.readFileSync(file, 'utf8')).toBe('a');
    await free(c);
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'undone' } });
    expect(tree()).toEqual({ 'Downloads/a.txt': 'a' });
  });

  /** The Trash may not be looked into, as without Full Disk Access. */
  const closed = (script: string) => `const F=require('fs');for(const k of ['readdirSync','lstatSync']){const f=F[k];F[k]=(p,...a)=>{if(String(p).includes(${JSON.stringify(path.join(dir, 'Trash')).slice(0, -1)}")){const e=new Error('no');e.code='EPERM';throw e}return f(p,...a)}};${script}`;
  const unopened = (script: string) => `const F=require('fs');{const f=F.openSync;F.openSync=(p,...a)=>{if(String(p).includes(${JSON.stringify(path.join(dir, 'Trash')).slice(0, -1)}")){const e=new Error('no');e.code='EPERM';throw e}return f(p,...a)}};${script}`;
  const copies = (id: string) => { try { return fs.readdirSync(path.join(dir, 'data', 'factory', 'folder-changes', id, 'old')); } catch { return []; } };

  it('a file the system deletes instead, saying all went well, is put back; so is a new file that is undone', async () => {
    const { c } = withTrash({ trash: async (p) => { trashed.push(path.basename(p)); fs.unlinkSync(p); } });
    const file = put(path.join(down, 'big.iso'), 'big');
    const v = await proposed(c, [{ trash: file }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped', message: expect.stringContaining('nothing was deleted') } });
    expect([trashed, tree(), copies(v.id)]).toEqual([['big.iso'], { 'Downloads/big.iso': 'big' }, []]);
    await free(c);
    await c.putBack(v.id);
    await free(c);
    const w = await proposed(c, [{ put: put(path.join(work, 'n.txt'), 'new'), to: path.join(docs, 'n.txt') }]);
    await c.approve(w.id, w.hash);
    await free(c);
    fs.unlinkSync(path.join(work, 'n.txt'));
    expect(await c.putBack(w.id)).toMatchObject({ change: { state: 'undone' } });
    expect([tree(), fs.readdirSync(work).map((n) => fs.readFileSync(path.join(work, n), 'utf8'))]).toEqual([{ 'Downloads/big.iso': 'big' }, ['new']]);
  });

  // Windows never says so: there it is another account's bin.
  const shutIt = it.skipIf(process.platform === 'win32');

  it('on Windows a bin that may not be looked into is another account\'s: what is in no other one is put back, and nothing is lost', async () => {
    for (const how of [closed, unopened]) {
      const { c, bin } = withTrash({}, 'const at=()=>{};', (script) => how(script).replaceAll("closed&&process.platform!=='win32'", 'false'));
      const file = put(path.join(down, 'a.txt'), 'a');
      const v = await proposed(c, [{ trash: file }]);
      expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped', steps: [{ done: false }], message: expect.stringContaining('nothing was deleted') } });
      expect([tree(), copies(v.id)]).toEqual([{ 'Downloads/a.txt': 'a' }, []]);
      await free(c);
      await c.putBack(v.id);
      await free(c);
      fs.rmSync(bin, { recursive: true });
      fs.rmSync(file);
    }
  });

  shutIt.each([['', () => closed], [', only its names seen', () => unopened]])('a Trash that may not be looked into%s: the card does not claim it is there, and Undo has a copy', async (_, how) => {
    const { c } = withTrash({}, 'const at=()=>{};', how());
    const file = put(path.join(down, 'a.txt'), 'a');
    const v = await proposed(c, [{ trash: file }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'applied', steps: [{ done: true, unseen: 'copy' }] } });
    expect([tree(), copies(v.id)]).toEqual([{}, ['0']]);
    await free(c);
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'undone' } });
    expect([tree(), copies(v.id)]).toEqual([{ 'Downloads/a.txt': 'a' }, []]);
  });

  shutIt('a read-only file goes too, and comes back from the copy with its rights and its date', async () => {
    const { c } = withTrash({}, 'const at=()=>{};', closed);
    const file = put(path.join(down, 'manual.pdf'), 'm');
    const day = new Date('2019-05-01T10:00:00Z');
    fs.utimesSync(file, day, day);
    fs.chmodSync(file, 0o444);
    const was = fs.statSync(file).mode;
    const v = await proposed(c, [{ trash: file }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'applied' } });
    await free(c);
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'undone' } });
    expect([fs.statSync(file).mode, fs.statSync(file).mtime]).toEqual([was, day]);
    fs.chmodSync(file, 0o644);
  });

  shutIt('the owner can have the copies deleted; then Undo says that the file is in the Trash', async () => {
    const { c } = withTrash({}, 'const at=()=>{};', closed);
    const v = await proposed(c, [{ trash: put(path.join(down, 'a.txt'), 'a') }]);
    expect(await c.release(v.id)).toMatchObject({ ok: false });
    await c.approve(v.id, v.hash);
    await free(c);
    expect(await c.release(v.id)).toMatchObject({ change: { steps: [{ unseen: 'gone' }] } });
    expect(copies(v.id)).toEqual([]);
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'applied', steps: [{ why: expect.stringContaining('put it back from there yourself') }] } });
  });

  it('a file that never went, and that the owner worked on since, is no trouble to Put back', async () => {
    const { c } = withTrash({ trash: async () => { throw new Error('no Trash'); } });
    const file = put(path.join(down, 'a.txt'), 'a');
    const v = await proposed(c, [{ trash: file }]);
    await c.approve(v.id, v.hash);
    await free(c);
    fs.unlinkSync(file);
    put(file, 'the owner\'s');
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'undone' } });
    expect([tree(), copies(v.id)]).toEqual([{ 'Downloads/a.txt': 'the owner\'s' }, []]);
  });

  it.each([['its content', 'content'], ['its number', 'number']])('an older file in the Trash is never taken for the one that went, by %s', async (_, how) => {
    const bin = path.join(dir, 'Trash');
    const file = put(path.join(down, 'a.txt'), 'a');
    // The older one: the same content, or, on another disk, the same number.
    put(path.join(bin, 'a.txt'), how === 'number' ? 'another' : 'a');
    const ino = String(fs.statSync(file, { bigint: true }).ino);
    const other = `const F=require('fs'),L=F.lstatSync;F.lstatSync=(p,o)=>{const s=L(p,o);if(s&&String(p).endsWith('Trash/a.txt')){s.ino=BigInt(${JSON.stringify(ino)});s.dev+=1n}return s};`;
    // The system deletes the file and says that all went well.
    const { c } = withTrash({ trash: async (p, before) => { await before(); fs.unlinkSync(p); } }, 'const at=()=>{};', (script) => (how === 'number' ? other + script : script));
    const v = await proposed(c, [{ trash: file }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped', message: expect.stringContaining('nothing was deleted') } });
    expect([tree(), fs.readdirSync(bin)]).toEqual([{ 'Downloads/a.txt': 'a' }, ['a.txt']]);
  });

  it('with an older file of the same content there, a late save is still said, and Undo takes the one that went', async () => {
    const bin = path.join(dir, 'Trash');
    put(path.join(bin, 'a.txt'), 'a');
    let late = true;
    const { c } = withTrash({ trash: async (p, before) => { await before(); if (late) saveOver(p, 'newest'); fs.renameSync(p, path.join(bin, 'a 2.txt')); } });
    const file = put(path.join(down, 'a.txt'), 'a');
    const v = await proposed(c, [{ trash: file }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'applied', steps: [{ why: expect.stringContaining('last moment') }] } });
    await free(c);
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'applied', steps: [{ why: expect.stringContaining('last moment') }] } });
    expect(fs.readdirSync(bin).sort()).toEqual(['a 2.txt', 'a.txt']);
    await free(c);
    fs.unlinkSync(path.join(bin, 'a 2.txt'));
    late = false;
    const w = await proposed(c, [{ trash: put(file, 'a') }]);
    await c.approve(w.id, w.hash);
    await free(c);
    expect(await c.putBack(w.id)).toMatchObject({ change: { state: 'undone' } });
    expect([tree(), fs.readdirSync(bin)]).toEqual([{ 'Downloads/a.txt': 'a' }, ['a.txt']]);
    await free(c);
    // Another one in its place there, or none: the older one is not a stand-in.
    const x = await proposed(c, [{ trash: file }]);
    await c.approve(x.id, x.hash);
    await free(c);
    fs.writeFileSync(path.join(bin, 'a 2.txt'), 'another');
    expect(await c.putBack(x.id)).toMatchObject({ change: { steps: [{ whyCode: { code: 'not-in-trash' } }] } });
    await free(c);
    fs.unlinkSync(path.join(bin, 'a 2.txt'));
    expect(await c.putBack(x.id)).toMatchObject({ change: { state: 'applied', steps: [{ why: expect.stringContaining('not in the Trash') }] } });
    expect(fs.readdirSync(bin)).toEqual(['a.txt']);
  });

  shutIt('says it when a copy could not be deleted', async () => {
    const { c } = withTrash({}, 'const at=()=>{};', closed);
    const v = await proposed(c, [{ trash: put(path.join(down, 'a.txt'), 'a') }]);
    await c.approve(v.id, v.hash);
    await free(c);
    const rm = vi.spyOn(fs.promises, 'rm').mockRejectedValue(new Error('no'));
    expect(await c.release(v.id)).toMatchObject({ ok: false, error: expect.stringContaining('not every copy') });
    rm.mockRestore();
    expect(await c.release(v.id)).toMatchObject({ change: { steps: [{ unseen: 'gone' }] } });
  });

  it('a new file named like a download can be undone', async () => {
    const { c, bin } = withTrash();
    const v = await proposed(c, [{ put: put(path.join(work, 'report.part'), 'r'), to: path.join(docs, 'report.part') }]);
    await c.approve(v.id, v.hash);
    await free(c);
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'undone' } });
    expect(fs.readdirSync(bin)).toEqual(['report 2.part']);
  });

  it('saved in the last moment: said, and the newer version is left in the Trash for the owner', async () => {
    const bin = path.join(dir, 'Trash');
    const { c } = withTrash({ trash: async (p) => { fs.writeFileSync(p, 'saved now'); fs.renameSync(p, path.join(bin, path.basename(p))); } });
    const v = await proposed(c, [{ trash: put(path.join(down, 'a.txt'), 'a') }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'applied', steps: [{ why: expect.stringContaining('last moment') }] } });
    await free(c);
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'applied', steps: [{ why: expect.stringContaining('last moment') }] } });
    expect([tree(), fs.readFileSync(path.join(bin, 'a.txt'), 'utf8')]).toEqual([{}, 'saved now']);
  });

  /** As an editor that saves by a new file under the old name. */
  const saveOver = (p: string, text: string): void => { fs.writeFileSync(`${p}.new`, text); fs.renameSync(`${p}.new`, p); };

  it('saved by a program that puts a new file in its place: before the last look it stays, after it that one is in the Trash, and said', async () => {
    const bin = path.join(dir, 'Trash');
    fs.mkdirSync(bin, { recursive: true });
    // Another one by that name is there from before.
    fs.writeFileSync(path.join(bin, 'a.txt'), 'long ago');
    let late = false;
    const { c } = withTrash({ trash: async (p, before) => { if (!late) saveOver(p, 'newer'); await before(); if (late) saveOver(p, 'newest'); fs.renameSync(p, path.join(bin, 'a 2.txt')); } });
    const file = put(path.join(down, 'a.txt'), 'a');
    const v = await proposed(c, [{ trash: file }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped', message: expect.stringContaining('changed since') } });
    expect([tree(), copies(v.id)]).toEqual([{ 'Downloads/a.txt': 'newer' }, []]);
    await free(c);
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'undone' } });
    await free(c);
    late = true;
    const w = await proposed(c, [{ trash: file }]);
    expect(await c.approve(w.id, w.hash)).toMatchObject({ change: { state: 'applied', steps: [{ why: expect.stringContaining('last moment') }] } });
    expect([tree(), fs.readFileSync(path.join(bin, 'a 2.txt'), 'utf8')]).toEqual([{}, 'newest']);
  });

  shutIt('where the owner has a new file by the name, the copy goes beside it at once, and the card names it', async () => {
    // The system deletes the file, and a new one is there before wmux looks.
    const file = put(path.join(down, 'a.txt'), 'a');
    const { c } = withTrash({ trash: async (p, before) => { await before(); fs.unlinkSync(p); put(p, 'new'); } });
    const v = await proposed(c, [{ trash: file }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped', message: expect.stringContaining('a (before).txt') } });
    expect([tree(), copies(v.id)]).toEqual([{ 'Downloads/a.txt': 'new', 'Downloads/a (before).txt': 'a' }, []]);
    await free(c);
    await c.putBack(v.id);
    await free(c);
    // The same at an Undo that has only the copy.
    const shut = withTrash({}, 'const at=()=>{};', closed).c;
    const w = await proposed(shut, [{ trash: file }]);
    await shut.approve(w.id, w.hash);
    await free(shut);
    put(file, 'newer');
    expect(await shut.putBack(w.id)).toMatchObject({ change: { state: 'undone', steps: [{ why: expect.stringContaining('a (before 2).txt') }] } });
    expect(tree()).toEqual({ 'Downloads/a.txt': 'newer', 'Downloads/a (before).txt': 'a', 'Downloads/a (before 2).txt': 'new' });
  });

  it('a new file that was given the number of the one the system deleted is not taken for it', async () => {
    const file = put(path.join(down, 'a.txt'), 'a');
    // Written over in place: the same number, as some disks give it to the next file.
    const { c } = withTrash({ trash: async (p, before) => { await before(); fs.writeFileSync(p, 'new'); } });
    const v = await proposed(c, [{ trash: file }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped', message: expect.stringContaining('a (before).txt') } });
    expect(tree()).toEqual({ 'Downloads/a.txt': 'new', 'Downloads/a (before).txt': 'a' });
  });

  it.runIf(process.platform === 'darwin')('a locked file is refused', async () => {
    const { c } = withTrash();
    const file = put(path.join(down, 'a.txt'), 'a');
    execFileSync('/usr/bin/chflags', ['uchg', file]);
    try {
      expect(await c.propose({ steps: [{ trash: file }] }, ctx)).toMatchObject({ ok: false, error: expect.stringContaining('locked') });
    } finally {
      execFileSync('/usr/bin/chflags', ['nouchg', file]);
    }
  });

  it('the Trash comes last, so a step that fails before it leaves the old file; on a system not measured it is refused', async () => {
    const { c } = withTrash();
    const old = put(path.join(docs, 'old.txt'), 'old');
    const v = await proposed(c, [{ trash: old }, { put: put(path.join(work, 'n.txt'), 'n'), to: path.join(docs, 'n.txt') }]);
    expect(v.steps.map((s) => s.op)).toEqual(['put', 'trash']);
    const none = withTrash({ trashHere: false }).c;
    expect(await none.propose({ steps: [{ trash: old }] }, ctx)).toMatchObject({ ok: false, error: expect.stringContaining('on this system') });
  });

  it('killed at any step on the way to the Trash, no file is lost, and none the owner moved away is called trashed', async () => {
    for (let k = 0; k < 4; k++) {
      const file = put(path.join(down, `f${k}.txt`), `text ${k}`);
      const cut = withTrash({}, `let k=0;const at=()=>{if(k++===${k})process.kill(process.pid,'SIGKILL')};`);
      const v = await proposed(cut.c, [{ trash: file }]);
      await cut.c.approve(v.id, v.hash);
      await free(cut.c);
      const { c, bin } = withTrash();
      await c.load();
      if (c.get(v.id)?.state === 'stopped') expect(await c.finish(v.id), String(k)).toMatchObject({ change: { state: 'applied' } });
      await free(c);
      expect([fs.readdirSync(down), fs.readdirSync(bin), copies(v.id)], String(k)).toEqual([[], [`f${k} 2.txt`], []]);
      expect(await c.putBack(v.id), String(k)).toMatchObject({ change: { state: 'undone' } });
      expect(fs.readFileSync(file, 'utf8')).toBe(`text ${k}`);
      await free(c);
      fs.unlinkSync(file);
    }
    const file = put(path.join(down, 'a.txt'), 'a');
    const { c } = withTrash({ trashMs: 20, trash: () => deliberateSleep(100, 'a Trash that answers late, and took nothing') });
    const v = await proposed(c, [{ trash: file }]);
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped' } });
    await free(c);
    fs.renameSync(file, path.join(docs, 'mine now.txt'));
    expect(await c.finish(v.id)).toMatchObject({ change: { state: 'stopped', message: expect.stringContaining('not there any more') } });
  });

  it('Undo leaves the Trash alone when it was emptied or the place is taken, and never takes another file from it', async () => {
    const { c, bin } = withTrash();
    const [a, b] = ['a.txt', 'b.txt'].map((n) => put(path.join(down, n), n));
    const v = await proposed(c, [{ trash: a }, { trash: b }]);
    await c.approve(v.id, v.hash);
    await free(c);
    fs.unlinkSync(path.join(bin, 'a 2.txt'));
    fs.writeFileSync(path.join(bin, 'a 3.txt'), 'another one');
    put(b, 'new');
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'applied', message: '2 of 2 could not be put back', steps: [{ why: expect.stringContaining('not in the Trash') }, { why: expect.stringContaining('already') }] } });
    expect([tree(), fs.readdirSync(bin).sort()]).toEqual([{ 'Downloads/b.txt': 'new' }, ['a 3.txt', 'b 2.txt']]);
    await free(c);
    fs.unlinkSync(b);
    expect(await c.putBack(v.id)).toMatchObject({ change: { message: '1 of 2 could not be put back' } });
    expect(tree()).toEqual({ 'Downloads/b.txt': 'b.txt' });
  });

  it.each([['', ''], [' where the disk has no links', `${NO_LINKS};`]])('an Undo out of the Trash that is killed at any step loses nothing and goes on%s', async (_, more) => {
    let ended = false;
    for (let k = 0; !ended && k < 20; k++) {
      const file = put(path.join(down, `f${k}.txt`), `text ${k}`);
      const { c, bin } = withTrash();
      const v = await proposed(c, [{ trash: file }]);
      await c.approve(v.id, v.hash);
      await free(c);
      const cut = withTrash({}, `${more}let k=0;const at=()=>{if(k++===${k})process.kill(process.pid,'SIGKILL')};`).c;
      await cut.load();
      ended = (await cut.putBack(v.id) as { change?: FolderChangeView }).change?.state === 'undone';
      await free(cut);
      const { c: again } = withTrash({}, `${more}const at=()=>{};`);
      await again.load();
      if (!ended) expect(await again.putBack(v.id), String(k)).toMatchObject({ change: { state: 'undone' } });
      expect([fs.readFileSync(file, 'utf8'), fs.readdirSync(bin), fs.readdirSync(down)], String(k)).toEqual([`text ${k}`, [], [`f${k}.txt`]]);
      fs.unlinkSync(file);
      await free(again);
    }
    expect(ended).toBe(true);
  });

  it('stopped right after the file went, Finish sees that it is there and asks for nothing twice', async () => {
    let die = true;
    const { c } = withTrash();
    const file = put(path.join(down, 'a.txt'), 'a');
    const v = await proposed(c, [{ trash: file }]);
    const inner = c as unknown as { save: (x: { steps: Array<{ status: string }> }) => Promise<void> };
    const save = inner.save.bind(c);
    vi.spyOn(inner, 'save').mockImplementation(async (x) => { if (die && x.steps[0].status === 'done') { die = false; x.steps[0].status = 'doing'; throw new Error('full'); } await save(x); });
    await c.approve(v.id, v.hash);
    expect(c.get(v.id)).toMatchObject({ state: 'stopped', canFinish: true });
    await free(c);
    expect(await c.finish(v.id)).toMatchObject({ change: { state: 'applied' } });
    expect(trashed).toEqual(['a.txt']);
  });

  it('holds the folder until the Trash has answered', async () => {
    let answer = (): void => undefined;
    const c = make({ trashMs: 30, trash: (p) => new Promise((resolve) => { answer = () => { fs.unlinkSync(p); resolve(); }; }) });
    const v = await proposed(c, [{ put: put(path.join(work, 'n.txt'), 'n'), to: path.join(docs, 'n.txt') }]);
    await c.approve(v.id, v.hash);
    await free(c);
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'stopped' } });
    await deliberateSleep(300, 'the process is over long before, and the folder still held');
    expect(await c.putBack(v.id)).toMatchObject({ ok: false, error: expect.stringContaining('another change') });
    answer();
    await free(c);
    expect(await c.putBack(v.id)).toMatchObject({ change: { state: 'undone' } });
    expect(tree()).toEqual({});
  });

  it('a journal it cannot read, or of a newer wmux, is left as it is and said', async () => {
    const c = make();
    const v = await proposed(c, [{ put: put(path.join(work, 'a.txt')), to: path.join(docs, 'a.txt') }]);
    const file = path.join(dir, 'data', 'factory', 'folder-changes', v.id, 'change.json');
    const mine = fs.readFileSync(file, 'utf8');
    for (const text of ['{', JSON.stringify({ ...JSON.parse(mine), version: 2 }), JSON.stringify({ ...JSON.parse(mine), roots: ['/'] }), mine.replace(/("rel":\s*\[\s*")a/, '$1../a')]) {
      fs.rmSync(`${file}.bak`, { force: true });
      fs.writeFileSync(file, text);
      const again = make();
      await again.load();
      expect([again.get(v.id), again.unreadablePaths()]).toEqual([null, [path.dirname(file)]]);
      now += FOLDER_CHANGE_LIMITS.KEEP_MS * 2;
      await again.prune();
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
      // Nothing is approved before the owner dismissed it.
      const next = await proposed(again, [{ put: path.join(work, 'a.txt'), to: path.join(docs, 'b.txt') }]);
      expect(await again.approve(next.id, next.hash)).toMatchObject({ ok: false, error: expect.stringContaining(path.dirname(file)) });
      expect([await again.dismissUnreadable('chg-0000000000000000'), await again.dismissUnreadable(v.id)]).toEqual([false, true]);
      expect(await again.approve(next.id, next.hash)).toMatchObject({ change: { state: 'applied' } });
      await free(again);
      fs.unlinkSync(path.join(docs, 'b.txt'));
      const kept = path.join(path.dirname(path.dirname(file)), `dismissed-${v.id}`);
      expect(fs.readFileSync(path.join(kept, 'change.json'), 'utf8')).toBe(text);
      fs.renameSync(kept, path.dirname(file));
    }
  });
});
