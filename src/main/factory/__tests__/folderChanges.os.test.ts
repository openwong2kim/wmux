// @wmux-lane integration -- real folders, and the real process that changes them
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectedFolder } from '../../../shared/botConnectedFolder';
import { FOLDER_CHANGE_LIMITS, type FolderChangeView } from '../../../shared/botFolderChange';
import { BotFileRecords } from '../botFileRecords';
import type { BotFilesContext } from '../botFiles';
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

/** The process, with `at` and more put into it. */
const scripted = (at: string, more = '') => ((id: string) => openApplier(id, APPLIER_SCRIPT.replace('const at=()=>{};', `${more};${at}`))) as typeof openApplier;
/** It is killed at its k-th step on the disk. */
const killedAt = (k: number, more = '') => scripted(`let k=0;const at=()=>{if(k++===${k})process.kill(process.pid,'SIGKILL')};`, more);
const NO_LINKS = "fs.linkSync=()=>{const e=new Error('no links');e.code='ENOTSUP';throw e}";
const make = (over: Partial<FolderChangeDeps> = {}) => new FolderChanges({
  wmuxDir: path.join(dir, 'data'), records, connected: () => list, closed: () => [path.join(dir, 'bots')], workFolder: () => work, enabled: () => true,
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

  it('in a conversation with outside text makes nothing that runs, but sorts installers as they are', async () => {
    may = { wake: 'w', outside: true };
    const c = make();
    const dmg = put(path.join(down, 'tool.dmg'));
    expect(await c.propose({ steps: [{ put: put(path.join(work, 'x.txt')), to: path.join(docs, 'x.html') }] }, ctx)).toMatchObject({ ok: false, error: expect.stringContaining('double click') });
    expect(await c.propose({ steps: [{ move: put(path.join(down, 'n.txt')), to: path.join(docs, 'n.command') }] }, ctx)).toMatchObject({ ok: false });
    expect(await c.propose({ steps: [{ move: put(path.join(down, 'notes.md')), to: path.join(docs, 'AGENTS.md') }] }, ctx)).toMatchObject({ ok: false, error: expect.stringContaining('agent') });
    expect(await c.propose({ steps: [{ move: dmg, to: `${path.join(docs, 'Installers', 'Mac', 'Old')}/` }] }, ctx)).toMatchObject({ ok: true, change: { outside: true } });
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
    (c as unknown as { deps: FolderChangeDeps }).deps.open = openApplier;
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
      const a = openApplier(id, APPLIER_SCRIPT.replace('const at=()=>{};', "const at=(n,w)=>{if(n==='link'&&w===1)process.kill(process.pid,'SIGSTOP')};"));
      return { ...a, ask: (m: Parameters<typeof a.ask>[0]) => a.ask(m, m.cmd === 'do' ? 700 : 5_000), gone: a.gone.then(() => held) };
    }) as typeof openApplier;
    expect(await c.approve(v.id, v.hash)).toMatchObject({ change: { state: 'stopped', message: expect.stringContaining('does not answer') } });
    for (const way of ['finish', 'putBack'] as const) expect(await c[way](v.id)).toMatchObject({ ok: false, error: expect.stringContaining('another change') });
    let_go();
    await free(c);
    (c as unknown as { deps: FolderChangeDeps }).deps.open = openApplier;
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
    expect(r).toMatchObject({ change: { state: 'undone', message: '1 of 3 could not be put back', steps: [{ done: false }, { done: true, why: expect.stringContaining('changed since') }, { done: false }] } });
    expect(tree()).toEqual({ 'Documents/n.txt': 'n and the owner\'s', 'Downloads/a.txt': 'a' });
    expect(fs.readdirSync(work).length).toBe(3);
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
      expect([again.list(), again.unreadablePaths()]).toEqual([[], [path.dirname(file)]]);
      now += FOLDER_CHANGE_LIMITS.KEEP_MS * 2;
      await again.prune();
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
    }
  });
});
