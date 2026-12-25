// @wmux-lane integration
// Links, hard links, renames and file names are the system's own.
// A bot's file tools in its work folder: what may be written from which
// conversation, and that a file with outside text marks the conversation that
// takes it in, on disk, before it does.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decideBotCommand, type BotCommandRule } from '../botCommandAllow';
import type { BotExecDecision } from '../botExec';
import { BotFileRecords } from '../botFileRecords';
import { ROUTINE_WRITE_LIMITS, decideBotFileTool, runsOnOpen, setRoutineWriteNotice, settleBotCommand, touchesWorkFolders, type BotFilesContext } from '../botFiles';
import { moveInFolder } from '../botFolderMove';
import { __resetConversationMarksForTesting, conversationFolders, conversationNoted, conversationTainted, heldBack, holdSignedInForWake, markConversation, noteConversationSaved, noteFoldersShown, setConversationMarkSaver, setSavedTextFolders, startConversation, takeMarkRefusals } from '../conversationMarks';
import { WakeTaint, runningWakeAttended, runningWakeReads, runningWakeWrites, setWakeTaint } from '../wakeTaint';
import type { WakeItem, WakeReason } from '../../../shared/wake';

const BOT = 'bot-0000000a';
let dir: string;
let ctx: BotFilesContext;
let running: WakeItem | null;
let saves: string[];
const wake = (reason: WakeReason): WakeItem => ({ id: 'w', botId: BOT, workspaceId: 'ws', reason, priority: 0, enqueuedAt: 1, attempts: 1, state: 'running' });
const put = (rel: string, text: string) => { const p = path.join(ctx.folder, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
const fresh = (marks: { tainted?: boolean; signedIn?: boolean; maybeSignedIn?: boolean } = {}) =>
  startConversation(BOT, { tainted: marks.tainted === true, signedIn: marks.signedIn === true }, { fresh: true, ...(marks.maybeSignedIn ? { maybeSignedIn: true } : {}) });
const tool = (name: string, input: Record<string, unknown>) => decideBotFileTool(name, input, ctx);
/** The bot saves a file, as claude would do it. */
async function write(rel: string, content: string) {
  const d = await tool('Write', { file_path: path.join(ctx.folder, rel), content });
  if (d.ok) { put(rel, content); d.ended?.('done'); }
  return d;
}
async function bash(command: string, rules: BotCommandRule[] = []): Promise<BotExecDecision> {
  const d = decideBotCommand(command, { botDir: ctx.folder, rules });
  const allowed: BotExecDecision = d.ok ? { ok: true, layer: d.matched === 'rule' ? 'rule' : d.layer, input: { command: d.run }, command }
    // As if the reviewer had allowed it.
    : d.layer === 'unlisted' ? { ok: true, layer: 'reviewer', input: { command: d.run }, command } : { ok: false, layer: d.layer, reason: d.reason };
  return settleBotCommand(allowed, command, ctx);
}

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wp2-files-')));
  ctx = { botId: BOT, wmuxDir: dir, folder: path.join(dir, 'bots', 'Desk'), hidden: path.join(dir, 'hidden'), records: new BotFileRecords(dir) };
  for (const d of [ctx.folder, ctx.hidden]) fs.mkdirSync(d, { recursive: true });
  running = wake({ kind: 'human', text: 'hi', source: 'desktop' });
  const runningWake = () => (running ? { item: running, startedAt: 1 } : null);
  setWakeTaint(new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake }), runningWake);
  fresh();
  saves = [];
  setConversationMarkSaver(async (id) => { saves.push(id); });
});
afterEach(() => {
  setWakeTaint(null);
  __resetConversationMarksForTesting();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('writing', () => {
  it('search, then save: the file is written and commands stay off; the next conversation is marked, on disk, by reading it', async () => {
    markConversation(BOT, 'tainted');
    expect([runningWakeWrites(BOT), runningWakeAttended(BOT)]).toEqual([{ wake: 'w', outside: true }, false]);
    expect((await write('news.md', 'from the web')).ok).toBe(true);
    put('own.md', 'the owner\'s');
    for (const take of [
      () => tool('Read', { file_path: path.join(ctx.folder, 'news.md') }),
      () => tool('Grep', { pattern: 'web' }),
      () => tool('Grep', { pattern: 'web', path: ctx.folder }),
      () => bash('cat news.md'),
    ]) {
      fresh();
      saves = [];
      expect((await tool('Read', { file_path: path.join(ctx.folder, 'own.md') })).ok).toBe(true);
      expect((await tool('Glob', { pattern: '*.md' })).ok).toBe(true);
      expect((await bash('cat own.md > own-copy.txt')).ok).toBe(true);
      expect([saves, runningWakeAttended(BOT)]).toEqual([[], true]);
      expect((await take()).ok).toBe(true);
      expect([saves, runningWakeAttended(BOT)]).toEqual([[BOT], false]);
    }
  });

  it('a mark that cannot be saved: nothing is read', async () => {
    markConversation(BOT, 'tainted');
    await write('news.md', 'from the web');
    fresh();
    setConversationMarkSaver(async () => { throw new Error('disk'); });
    for (const d of [await tool('Read', { file_path: 'news.md' }), await tool('Grep', { pattern: 'x' }), await bash('cat news.md'), await bash('./own.sh', [{ argv: ['./own.sh'] }])]) {
      expect(d).toMatchObject({ ok: false, reason: expect.stringContaining('could not be saved') });
    }
  });

  it('with a signed-in task\'s data, held or possible, nothing is written; nor in a wake the owner did not start', async () => {
    const input = { file_path: path.join(ctx.folder, 'a.md'), content: 'x' };
    fresh({ signedIn: true });
    expect(await tool('Write', input)).toMatchObject({ ok: false, reason: expect.stringContaining('signed-in') });
    fresh({ maybeSignedIn: true });
    expect((await tool('Write', input)).ok).toBe(false);
    fresh();
    holdSignedInForWake(BOT);
    expect((await tool('Write', input)).ok).toBe(false);
    __resetConversationMarksForTesting();
    expect((await tool('Write', input)).ok).toBe(false);
    for (const reason of [{ kind: 'look', slot: 1 }, { kind: 'guest', guestId: 'g', guestName: 'G', cardId: 'c', text: 't' }, { kind: 'mention', cardId: 'c', handoffId: 'h', fromBotId: 'b' }] as WakeReason[]) {
      fresh();
      running = wake(reason);
      expect((await tool('Write', input)).ok, reason.kind).toBe(false);
      expect((await tool('Edit', input)).ok, reason.kind).toBe(false);
    }
    expect(ctx.records.get(BOT, 'a.md')).toBeNull();
  });

  it('after outside text: new files and its own unchanged ones, never the owner\'s, none that runs on a double click', async () => {
    await write('list.md', 'one');
    const own = put('own.md', 'the owner\'s');
    markConversation(BOT, 'tainted');
    const edit = await tool('Edit', { file_path: path.join(ctx.folder, 'list.md'), old_string: 'one', new_string: 'two' });
    expect(edit.ok).toBe(true);
    if (edit.ok) edit.ended?.('failed');
    expect(await tool('Write', { file_path: own, content: 'x' })).toMatchObject({ ok: false, reason: expect.stringContaining('nobody changed') });
    await write('mine.md', 'v1');
    put('mine.md', 'the owner changed it');
    expect((await tool('Write', { file_path: path.join(ctx.folder, 'mine.md'), content: 'v2' })).ok).toBe(false);
    for (const name of ['a.html', 'a.LNK', 'a.command', 'a.svg', 'x.app/Contents/a.txt', 'a.bat. ', 'desktop.ini']) {
      expect(runsOnOpen(name), name).toBe(true);
      expect((await tool('Write', { file_path: path.join(ctx.folder, name), content: 'x' })).ok, name).toBe(false);
    }
    expect(['a.md', 'a.csv', 'html', 'notes.html.txt'].some(runsOnOpen)).toBe(false);
    // Without outside text the owner's word is enough.
    fresh();
    expect([(await tool('Write', { file_path: own, content: 'x' })).ok, (await tool('Write', { file_path: path.join(ctx.folder, 'a.html'), content: 'x' })).ok]).toEqual([true, true]);
  });
});

it('a write refused by what the conversation holds is noted for the new-conversation button; one refused anywhere is not', async () => {
  const own = put('own.md', 'the owner\'s');
  const say = async (file: string) => {
    takeMarkRefusals(BOT);
    expect((await tool('Write', { file_path: file, content: 'x' })).ok, file).toBe(false);
    return [...takeMarkRefusals(BOT)];
  };
  const inside = (name: string) => path.join(ctx.folder, name);
  markConversation(BOT, 'tainted');
  expect([await say(own), await say(inside('a.html')), await say('/etc/hosts')]).toEqual([['tainted'], ['tainted'], []]);
  fresh({ tainted: true, signedIn: true });
  expect([await say(inside('new.md')), await say('/etc/hosts')]).toEqual([['signedIn'], []]);
  // Only the note that it may hold such data: that note, as the turn's start
  // has it (heldBack), for a file and for a command that writes one.
  fresh({ maybeSignedIn: true });
  expect(await say(inside('new.md'))).toEqual(['maybeSignedIn']);
  expect(heldBack(BOT).has('maybeSignedIn')).toBe(true);
  expect((await bash('ls > list.txt')).ok).toBe(false);
  expect([...takeMarkRefusals(BOT)]).toEqual(['maybeSignedIn']);
});

describe('the owner\'s files', () => {
  const copies = () => { try { return fs.readdirSync(path.join(dir, 'factory', 'bot-file-copies', BOT)).filter((n) => n.endsWith('.bin')).map((n) => fs.readFileSync(path.join(dir, 'factory', 'bot-file-copies', BOT, n), 'utf8')); } catch { return []; } };

  it('one the bot edited when asked is still the owner\'s: after outside text it is not replaced; the version before is kept', async () => {
    const file = put('report.md', 'the owner\'s report');
    for (const [from, to] of [['report', 'summary'], ['summary', 'final summary']]) {
      const d = await tool('Edit', { file_path: file, old_string: from, new_string: to });
      expect(d.ok).toBe(true);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(from, to));
      if (d.ok) d.ended?.('done');
    }
    // The owner's version, not the step between.
    expect(copies()).toEqual(['the owner\'s report']);
    markConversation(BOT, 'tainted');
    expect((await tool('Write', { file_path: file, content: 'poisoned' })).ok).toBe(false);
    expect((await tool('Edit', { file_path: file, old_string: 'final', new_string: 'x' })).ok).toBe(false);
    fresh();
    await write('own.md', 'v1');
    await write('own.md', 'v2');
    expect(copies()).toHaveLength(1);
  });

  it('nothing is changed when no copy can be kept', async () => {
    const file = put('report.md', 'the owner\'s');
    fs.mkdirSync(path.join(dir, 'factory'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'factory', 'bot-file-copies'), 'in the way');
    expect(await tool('Write', { file_path: file, content: 'x' })).toMatchObject({ ok: false, reason: expect.stringContaining('no copy') });
  });

  it('an edit of a file that is not in the work folder is refused, and marks nothing afterwards', async () => {
    fs.writeFileSync(path.join(ctx.hidden, 'before.md'), 'old');
    put('own.md', 'mine');
    markConversation(BOT, 'tainted');
    expect(await tool('Edit', { file_path: path.join(ctx.hidden, 'before.md'), old_string: 'old', new_string: 'new' })).toMatchObject({ ok: false, reason: expect.stringContaining('as a new file') });
    fresh();
    saves = [];
    expect((await tool('Read', { file_path: path.join(ctx.folder, 'own.md') })).ok).toBe(true);
    expect(saves).toEqual([]);
  });

  it('after outside text: no file an agent loads, and short names', async () => {
    markConversation(BOT, 'tainted');
    for (const name of ['CLAUDE.md', 'sub/AGENTS.md', '.mcp.json', '.cursor/rules.md', 'a/b/c.md', `${'x'.repeat(80)}.md`]) {
      expect((await tool('Write', { file_path: path.join(ctx.folder, name), content: 'x' })).ok, name).toBe(false);
    }
    expect((await tool('Write', { file_path: path.join(ctx.folder, 'week 1', 'news.md'), content: 'x' })).ok).toBe(true);
  });
});

describe('paths', () => {
  it('a folder replaced by a link during the turn is not used', async () => {
    put('a.md', 'x');
    const other = path.join(dir, 'other');
    fs.renameSync(ctx.folder, other);
    fs.symlinkSync(other, ctx.folder, 'junction');
    for (const d of [await tool('Read', { file_path: 'a.md' }), await tool('Write', { file_path: 'b.md', content: '' }), await tool('Glob', { pattern: '*' }), await bash('ls')]) {
      expect(d).toMatchObject({ ok: false, reason: expect.stringContaining('replaced') });
    }
  });

  it('a relative path, or one claude put under the session\'s cwd, is the work folder\'s; old files stay readable', async () => {
    const real = put('a.md', 'x');
    for (const p of ['a.md', './a.md', path.join(ctx.hidden, 'a.md'), real]) expect(await tool('Read', { file_path: p }), p).toMatchObject({ ok: true, input: { file_path: real } });
    expect(await tool('Write', { file_path: path.join(ctx.hidden, 'new', 'b.md'), content: '' })).toMatchObject({ ok: true, input: { file_path: path.join(ctx.folder, 'new', 'b.md') } });
    fs.writeFileSync(path.join(ctx.hidden, 'before.md'), 'x');
    expect(await tool('Read', { file_path: path.join(ctx.hidden, 'before.md') })).toMatchObject({ ok: true, input: { file_path: path.join(ctx.hidden, 'before.md') } });
    fs.mkdirSync(path.join(ctx.hidden, 'research'));
    fs.writeFileSync(path.join(ctx.hidden, 'research', 'mail.md'), 'x');
    fs.mkdirSync(path.join(ctx.hidden, 'skills', 's', 'proposed'), { recursive: true });
    fs.writeFileSync(path.join(ctx.hidden, 'skills', 's', 'proposed', 'SKILL.md'), 'x');
    // Not those two: claude is sent to the work folder, where they are not.
    for (const p of ['research/mail.md', 'skills/s/proposed/SKILL.md']) {
      expect(await tool('Read', { file_path: path.join(ctx.hidden, p) }), p).toMatchObject({ ok: true, input: { file_path: path.join(ctx.folder, p) } });
    }
    for (const p of ['../x.md', path.join(dir, 'elsewhere.md'), '.env', path.join(dir, 'bots', 'Other', 'a.md')]) {
      expect((await tool('Read', { file_path: p })).ok, p).toBe(false);
      expect((await tool('Write', { file_path: p, content: '' })).ok, p).toBe(false);
      expect((await tool('Grep', { pattern: 'x', path: p })).ok, p).toBe(false);
    }
  });

  it('a repository read never reaches the bots\' folders', () => {
    const root = path.join(dir, 'bots');
    expect([ctx.folder, root, dir, path.join(root, 'Other', 'a.md')].map((p) => touchesWorkFolders(p, root))).toEqual([true, true, true, true]);
    expect([ctx.hidden, path.join(dir, 'bots-2')].map((p) => touchesWorkFolders(p, root))).toEqual([false, false]);
    expect(touchesWorkFolders(dir, path.join(dir, 'none'))).toBe(false);
  });
});

describe('a routine', () => {
  let said: Array<[string, string]>;
  let wakes = 0;
  beforeEach(() => {
    said = [];
    setRoutineWriteNotice((_bot, wakeId, reason) => { said.push([wakeId, reason]); });
    wakes += 1;
    running = { ...wake({ kind: 'routine', routineId: 'r', dueAt: 1 }), id: `wake-r${wakes}` };
  });
  afterEach(() => setRoutineWriteNotice(null));

  it('saves new files and changes its own, day after day, also after a search; never the owner\'s; and says a refusal', async () => {
    expect((await write('daily.md', 'monday')).ok).toBe(true);
    markConversation(BOT, 'tainted');
    expect((await write('daily.md', 'monday, tuesday')).ok).toBe(true);
    // Its conversation had taken in outside text by then.
    expect(ctx.records.get(BOT, 'daily.md')?.outside).toBe(true);
    expect(said).toEqual([]);
    const own = put('own.md', 'the owner\'s');
    fresh();
    expect(await tool('Write', { file_path: own, content: 'x' })).toMatchObject({ ok: false, reason: expect.stringContaining('nobody watching') });
    expect(await tool('Write', { file_path: path.join(ctx.folder, 'a.html'), content: 'x' })).toMatchObject({ ok: false });
    expect((await tool('Write', { file_path: path.join(dir, 'elsewhere.md'), content: 'x' })).ok).toBe(false);
    fresh({ maybeSignedIn: true });
    expect((await write('daily.md', 'x')).ok).toBe(false);
    expect((await moveInFolder({ trash: ['daily.md'] }, { ...ctx, trash: async () => undefined })).ok).toBe(false);
    expect(said.map(([id]) => id)).toEqual(Array(5).fill(running!.id));
    expect(runningWakeAttended(BOT)).toBe(false);
  });

  it('not with a signed-in task\'s data, and only so much each time', async () => {
    fresh({ maybeSignedIn: true });
    expect((await write('daily.md', 'x')).ok).toBe(false);
    fresh();
    for (let k = 0; k < ROUTINE_WRITE_LIMITS.FILES; k += 1) expect((await write(`n${k}.md`, 'x')).ok).toBe(true);
    expect(await write('one-more.md', 'x')).toMatchObject({ ok: false, reason: expect.stringContaining('at most') });
    running = { ...running!, id: 'wake-next' };
    expect((await write('one-more.md', 'x')).ok).toBe(true);
    expect((await write('big.md', 'x'.repeat(ROUTINE_WRITE_LIMITS.BYTES))).ok).toBe(false);
    // What it writes over makes room for what it writes.
    const made = vi.spyOn(ctx.records, 'madeBytes').mockReturnValue(ROUTINE_WRITE_LIMITS.TOTAL);
    expect((await write('one-more.md', 'y')).ok).toBe(true);
    expect((await write('one-more.md', 'yy')).ok).toBe(false);
    made.mockRestore();
    // What it made fills its share: no more, until some of it is gone.
    vi.spyOn(ctx.records, 'madeBytes').mockReturnValue(ROUTINE_WRITE_LIMITS.TOTAL);
    expect(await write('last.md', 'x')).toMatchObject({ ok: false, reason: expect.stringContaining('1 GB') });
  });
});

describe('a command that writes over or deletes files', () => {
  const kept = () => { try { const d = path.join(dir, 'factory', 'bot-file-copies', BOT); return fs.readdirSync(d).filter((n) => n.endsWith('.bin')).map((n) => fs.readFileSync(path.join(d, n), 'utf8')).sort(); } catch { return []; } };

  it.each(['echo x > own.md', 'echo x >> own.md', 'mkdir q && echo x > own.md', 'cat b.md | sort > own.md', 'echo a > own.md; echo b > own.md'])('%s keeps the owner\'s version first', async (line) => {
    for (const p of ['own.md', 'b.md']) put(p, `owner ${p}`);
    expect((await bash(line)).ok).toBe(true);
    expect(kept()).toEqual(['owner own.md']);
  });

  it('one that writes over nothing, or over the bot\'s own file, keeps none', async () => {
    put('own.md', 'mine');
    put('d/in.md', 'mine');
    await write('made.md', 'v1');
    for (const line of ['echo x > new.md', 'echo x > made.md', 'mkdir m n', 'mv own.md d', 'mv own.md d/', 'mv -n own.md renamed.md', 'cp -Rp d e', 'cp own.md made.md d', 'cp own.md d/../copy.md'.replace('d/../', ''), 'ls > list.txt', 'rm made.md']) expect((await bash(line)).ok, line).toBe(true);
    expect(kept()).toEqual([]);
  });

  // Each of these could write over a file of the owner's, or could not be told.
  it.each([
    'cp -R src/. dst', 'cp -R src/ dst', 'cp -RT src dst', 'cp --parents a/own.md dst', 'cp -R . dst', 'cp -R -- src dst', 'cp src dst -R',
    'mkdir Taxi; mv t.pdf Taxi', 'mkdir x && mv own.md x', 'mv own.md x/ && cp -R y/x .', 'mv own.md x.md && echo x > x.md', 'mv own.md x.md; rm x.md', 'cp own.md n.md; mv b.md n.md', 'ls | cp own.md n.md', 'mv own.md n.md > log.txt',
    'cp b.md own.md', 'mv b.md own.md', 'mv b.md a', 'cp a/own.md dst/own.md', 'cp -R src dst', 'cp own.md a/own.md x', 'mv own.md b.md missing', 'mv own.md missing/', 'cp own.md a/own.md dst2',
    'rm own.md', 'rm -- made.md',
  ])('%s does not run', async (line) => {
    for (const p of ['own.md', 'b.md', 'a/own.md', 'a/b.md', 'src/own.md', 'dst/own.md', 'dst/src/own.md', 't.pdf', 'Taxi', 'y/x/own.md', 'dst2/z.md']) put(p, `owner ${p}`);
    await write('made.md', 'v1');
    const d = await bash(line);
    expect(d.ok).toBe(false);
    expect(kept()).toEqual([]);
  });

  it('two spellings of a name: the disk says whether it is taken', async () => {
    put('a.md', 'owner');
    put('A.md', 'owner two');
    expect((await bash('mv a.md A.md')).ok).toBe(false);
  });

  it('rm of a file the owner had the bot edit does not run either', async () => {
    const file = put('own.md', 'owner');
    const d = await tool('Edit', { file_path: file, old_string: 'owner', new_string: 'edited' });
    put('own.md', 'edited');
    if (d.ok) d.ended?.('done');
    expect(await bash('rm own.md')).toMatchObject({ ok: false, reason: expect.stringContaining('Trash') });
  });
});

describe('folder_move', () => {
  const binned: string[] = [];
  let onTrash = (): void => undefined;
  const move = (req: unknown) => moveInFolder(req, { ...ctx, trash: async (p) => { onTrash(); binned.push(path.basename(p)); fs.rmSync(p, { recursive: true }); } });
  const list = () => (fs.readdirSync(ctx.folder, { recursive: true }) as string[]).map((p) => p.split(path.sep).join('/')).sort();
  beforeEach(() => { binned.length = 0; onTrash = () => undefined; });

  it('sorts the owner\'s files into folders it makes, renames, and puts away; the answer says what was done', async () => {
    for (const p of ['a.pdf', 'b.pdf', 'c.pdf', 'old/x.txt']) put(p, p);
    fs.mkdirSync(path.join(ctx.folder, 'Feb'));
    expect(await move({ moves: [{ from: 'a.pdf', to: 'Jan/' }, { from: path.join(ctx.folder, 'b.pdf'), to: 'Feb' }, { from: 'c.pdf', to: 'Mar/taxi.pdf' }, { from: 'Mar/taxi.pdf', to: 'Mar/Taxi.pdf' }], trash: ['old'] })).toEqual({
      ok: true,
      moved: [{ from: 'a.pdf', to: 'Jan/a.pdf' }, { from: 'b.pdf', to: 'Feb/b.pdf' }, { from: 'c.pdf', to: 'Mar/taxi.pdf' }, { from: 'Mar/taxi.pdf', to: 'Mar/Taxi.pdf' }],
      trashed: ['old'],
    });
    expect(list()).toEqual(['Feb', 'Feb/b.pdf', 'Jan', 'Jan/a.pdf', 'Mar', 'Mar/Taxi.pdf']);
    expect(fs.statSync(path.join(ctx.folder, 'Jan', 'a.pdf')).nlink).toBe(1);
    expect(binned).toEqual(['old']);
  });

  it('never overwrites, never leaves the folder, and stops at the first it cannot do', async () => {
    for (const p of ['a.md', 'b.md', 'd/in.md']) put(p, p);
    for (const [from, to] of [['b.md', 'd/in.md'], ['a.md', '../a.md'], ['a.md', path.join(dir, 'a.md')], ['a.md', '.env'], ['nothing.md', 'x.md'], ['.', 'x'], ['d', 'd/e'], ['a.md', '.']]) {
      const before = list();
      const r = await move({ moves: [{ from, to }] });
      if (to !== '.') expect(r, `${from} ${to}`).toMatchObject({ ok: false, code: 'stopped' });
      expect(list(), `${from} ${to}`).toEqual(before);
    }
    expect(await move({ moves: [{ from: 'a.md', to: 'z.md' }, { from: 'b.md', to: 'z.md' }, { from: 'd', to: 'y' }] })).toMatchObject({ ok: false, message: expect.stringContaining('is taken'), moved: [{ from: 'a.md', to: 'z.md' }] });
    expect(fs.readFileSync(path.join(ctx.folder, 'd', 'in.md'), 'utf8')).toBe('d/in.md');
    for (const bad of [{}, { moves: 'x' }, { moves: [{ from: 'a' }] }, { trash: [1] }, { trash: Array(101).fill('a') }]) expect(await move(bad)).toMatchObject({ code: 'invalid_argument' });
  });

  it('the records go along: the mark, and what the bot made', async () => {
    markConversation(BOT, 'tainted');
    await write('news.md', 'from the web');
    fresh();
    await write('list.md', 'one');
    expect((await move({ moves: [{ from: 'news.md', to: 'week/news.md' }, { from: 'list.md', to: 'week/list.md' }, { from: 'week', to: 'old/week' }] })).ok).toBe(true);
    const at = (n: string) => path.join(ctx.folder, 'old', 'week', n);
    expect(ctx.records.get(BOT, 'news.md')).toBeNull();
    expect(ctx.records.ownUnchanged(BOT, 'old/week/list.md', at('list.md'))).toBe(true);
    put('old/week/news.md', 'changed by the owner');
    saves = [];
    expect((await tool('Read', { file_path: at('news.md') })).ok).toBe(true);
    expect(saves).toEqual([BOT]);
  });

  it('after outside text, and in a routine: only files the bot made, under plain names; with a signed-in task\'s data, or unattended: nothing', async () => {
    await write('mine.md', 'x');
    put('own.md', 'the owner\'s');
    put('d/own.md', 'the owner\'s');
    for (const begin of [() => { fresh(); markConversation(BOT, 'tainted'); }, () => { fresh(); running = wake({ kind: 'routine', routineId: 'r', dueAt: 1 }); }]) {
      begin();
      for (const req of [{ moves: [{ from: 'own.md', to: 'x.md' }] }, { trash: ['own.md'] }, { trash: ['d'] }, { moves: [{ from: 'mine.md', to: 'mine.command' }] }, { moves: [{ from: 'mine.md', to: 'AGENTS.md' }] }]) {
        expect(await move(req), JSON.stringify(req)).toMatchObject({ ok: false, code: 'stopped' });
      }
      expect((await move({ moves: [{ from: 'mine.md', to: 'm/mine.md' }, { from: 'm/mine.md', to: 'mine.md' }] })).ok).toBe(true);
    }
    running = wake({ kind: 'mention', cardId: 'c', handoffId: 'h', fromBotId: 'b' });
    fresh();
    expect(await move({ trash: ['mine.md'] })).toMatchObject({ code: 'not_authorized' });
    running = wake({ kind: 'human', text: 'hi', source: 'desktop' });
    fresh({ signedIn: true });
    expect(await move({ trash: ['mine.md'] })).toMatchObject({ code: 'not_authorized' });
    expect(binned).toEqual([]);
  });

  it('a move that could not take the old name away leaves the file as it was; one cut in half is finished by the same call', async () => {
    const a = put('a.md', 'x');
    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((p) => { if (p === a) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); unlink(p); });
    expect(await move({ moves: [{ from: 'a.md', to: 'b.md' }] })).toMatchObject({ ok: false, message: expect.stringContaining('has it open') });
    spy.mockRestore();
    expect([list(), fs.statSync(a).nlink]).toEqual([['a.md'], 1]);
    // wmux ended between the two halves.
    fs.linkSync(a, path.join(ctx.folder, 'b.md'));
    expect(await move({ trash: ['a.md'] })).toMatchObject({ ok: false, message: expect.stringContaining('hard link') });
    expect(await move({ moves: [{ from: 'a.md', to: 'c.md' }] })).toMatchObject({ ok: false, message: expect.stringContaining('hard link') });
    expect(await move({ moves: [{ from: 'a.md', to: 'b.md' }] })).toMatchObject({ ok: true, moved: [{ from: 'a.md', to: 'b.md' }] });
    expect(list()).toEqual(['b.md']);
  });

  it.each([['a.md', 'A.md'], ['caf\u00e9.md', 'cafe\u0301.md']])('a file with a second link outside the folder, given its own name in another spelling (%s), stays', async (from, to) => {
    const file = put(from, 'x');
    const elsewhere = path.join(dir, 'elsewhere.md');
    fs.linkSync(file, elsewhere);
    await move({ moves: [{ from, to }] });
    expect(list()).toHaveLength(1);
    expect(fs.readFileSync(path.join(ctx.folder, list()[0]), 'utf8')).toBe('x');
    expect(fs.statSync(elsewhere).nlink).toBe(2);
  });

  it('stops between two items when the turn is stopped, another began, or a signed-in task\'s data came', async () => {
    const turn = running;
    for (const [change, back] of [[() => { running = null; }, () => { running = turn; }], [() => { running = { ...turn!, id: 'other' }; }, () => { running = turn; }], [() => markConversation(BOT, 'signedIn'), () => fresh()]] as const) {
      for (const p of ['a.md', 'b.md']) put(p, 'x');
      onTrash = change;
      expect(await move({ trash: ['a.md', 'b.md'] })).toMatchObject({ ok: false, code: 'stopped', trashed: ['a.md'] });
      expect(list()).toEqual(['b.md']);
      back();
    }
  });

  it('a refusal by what the conversation holds is noted for the new-conversation button; one that comes in any, or in a routine, is not', async () => {
    put('theirs.md', 'the owner\'s');
    const say = async (req: unknown) => {
      takeMarkRefusals(BOT);
      expect((await move(req)).ok, JSON.stringify(req)).toBe(false);
      return [...takeMarkRefusals(BOT)];
    };
    const theirs = { trash: ['theirs.md'] };
    const elsewhere = { trash: ['/etc/hosts'] };
    markConversation(BOT, 'tainted');
    expect([await say(theirs), await say(elsewhere)]).toEqual([['tainted'], []]);
    const { writes } = ctx;
    ctx.writes = () => ({ wake: 'r', outside: true, routine: true });
    expect(await say(theirs)).toEqual([]);
    ctx.writes = writes;
    fresh({ tainted: true, signedIn: true });
    expect([await say(theirs), await say(elsewhere)]).toEqual([['signedIn'], []]);
    fresh({ maybeSignedIn: true });
    expect(await say(theirs)).toEqual(['maybeSignedIn']);
  });

  it('an item the disk will not say anything about ends the call as any other: what was done is recorded and told', async () => {
    await write('list.md', 'one');
    put('b.md', 'x');
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, o?: object) => {
      if (String(p).endsWith('b.md')) throw Object.assign(new Error('not a folder'), { code: 'ENOTDIR' });
      return lstat(p, o as never);
    }) as typeof fs.lstatSync);
    const r = await move({ moves: [{ from: 'list.md', to: 'new.md' }, { from: 'b.md', to: 'c.md' }] });
    vi.mocked(fs.lstatSync).mockRestore();
    expect(r).toMatchObject({ ok: false, code: 'stopped', moved: [{ from: 'list.md', to: 'new.md' }] });
    expect(new BotFileRecords(dir).ownUnchanged(BOT, 'new.md', path.join(ctx.folder, 'new.md'))).toBe(true);
  });

  it('a move whose record could not be saved is said, and saved before the next turn', async () => {
    await write('list.md', 'one');
    const save = vi.spyOn(ctx.records as unknown as { save: () => boolean }, 'save').mockReturnValue(false);
    expect(await move({ moves: [{ from: 'list.md', to: 'new.md' }] })).toMatchObject({ ok: false, message: expect.stringContaining('could not save its record'), moved: [{ from: 'list.md', to: 'new.md' }] });
    save.mockRestore();
    expect(new BotFileRecords(dir).get(BOT, 'new.md')).toBeNull();
    ctx.records.settle(BOT, ctx.folder);
    expect(new BotFileRecords(dir).ownUnchanged(BOT, 'new.md', path.join(ctx.folder, 'new.md'))).toBe(true);
  });

  it('saves the records once for all of a call\'s moves, and not at all when it moved none of them', async () => {
    await write('list.md', 'one');
    for (const p of ['a.pdf', 'b.pdf']) put(p, p);
    const save = vi.spyOn(ctx.records as unknown as { save: () => boolean }, 'save');
    expect((await move({ moves: [{ from: 'a.pdf', to: 'p/' }, { from: 'b.pdf', to: 'p/' }] })).ok).toBe(true);
    expect(save).toHaveBeenCalledTimes(0);
    expect((await move({ moves: [{ from: 'list.md', to: 'q/list.md' }, { from: 'q', to: 'r' }] })).ok).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(new BotFileRecords(dir).ownUnchanged(BOT, 'r/list.md', path.join(ctx.folder, 'r', 'list.md'))).toBe(true);
  });

  it('what the Trash does not take stays', async () => {
    put('a.md', 'x');
    expect(await moveInFolder({ trash: ['a.md'] }, { ...ctx, trash: async () => { throw new Error('no trash'); } })).toMatchObject({ ok: false, message: expect.stringContaining('stays') });
    expect(list()).toEqual(['a.md']);
  });
});

describe('commands and files with outside text', () => {
  beforeEach(async () => {
    markConversation(BOT, 'tainted');
    await write('news.md', 'from the web');
    put('own.md', 'mine');
    put('sub/own.md', 'mine too');
    fs.copyFileSync(path.join(ctx.folder, 'news.md'), path.join(ctx.folder, 'copy.txt'));
    fresh();
    saves = [];
  });

  it.each(['ls -la', 'cat own.md', 'cat own.md | head -1 > top.md', 'mkdir new', 'mv news.md old.md', 'cp news.md new.md', 'rm news.md', 'stat news.md', 'find . -name news.md', 'grep x sub/own.md', 'echo news.md', 'cat own.md 2>/dev/null'])('%s takes nothing in', async (line) => {
    expect((await bash(line)).ok).toBe(true);
    expect(saves).toEqual([]);
  });

  it.each(['cat news.md', 'cat ./news.md', 'cat copy.txt', 'cat < news.md', 'cat own.md && head -1 news.md', 'ls | cat news.md', 'grep -r web', 'grep -Rn web .', 'grep --directories=recurse web sub', 'grep -fnews.md own.md', 'grep --file=copy.txt own.md', 'rg web', 'git log -p', 'wc --files0-from=own.md', 'cat sub/../news.md', 'cat news.md 2>/dev/null', 'date -f news.md'])('%s takes it in: marked first', async (line) => {
    // `cat a file` after a pipe reads the file too.
    expect((await bash(line)).ok).toBe(true);
    expect(saves).toEqual([BOT]);
  });

  it.each(['cat news.md > x.md', 'cat news.md | sort >> x.md', 'mv news.md b.md; cat b.md', 'cp news.md b.md && cat b.md', 'nl news.md', 'diff news.md own.md', 'cat news.md && mkdir y', 'cp news.md b.md && echo . >> b.md', 'mv news.md b.md; echo x > c.md', 'echo . >> news.md', 'echo . >> copy.txt'])('%s does not run', async (line) => {
    expect(await bash(line)).toMatchObject({ ok: false, layer: 'outside' });
    expect(saves).toEqual([]);
  });

  it('a file the owner changed is still known after a command moved it', async () => {
    put('news.md', 'from the web, and the owner\'s line');
    expect((await bash('mv news.md later.md')).ok).toBe(true);
    fs.renameSync(path.join(ctx.folder, 'news.md'), path.join(ctx.folder, 'later.md'));
    expect(saves).toEqual([]);
    expect((await bash('cat later.md')).ok).toBe(true);
    expect(saves).toEqual([BOT]);
  });

  it('where a signed-in task\'s data may be, only a built-in line without a file as its output runs', async () => {
    const rules = [{ argv: ['./own.sh'] }];
    for (const hold of [() => fresh({ maybeSignedIn: true }), () => { fresh(); holdSignedInForWake(BOT); }]) {
      hold();
      for (const line of ['echo "mail text" > note.txt', 'echo x >> own.md', 'cat own.md | sort > s.txt', 'mkdir "mail text"', 'touch x', 'cp own.md b.md']) {
        expect(await bash(line), line).toMatchObject({ ok: false, layer: 'outside', reason: expect.stringContaining('signed-in') });
      }
      expect((await bash('./own.sh', rules)).ok).toBe(false);
      expect([(await bash('cat own.md')).ok, (await bash('ls 2>/dev/null')).ok]).toEqual([true, true]);
    }
  });

  it('a program the owner allowed is marked first while the folder holds such a file', async () => {
    const rules = [{ argv: ['./own.sh'] }];
    expect((await bash('./own.sh', rules)).ok).toBe(true);
    expect(saves).toEqual([BOT]);
    fresh();
    saves = [];
    for (const f of ['news.md', 'copy.txt']) fs.rmSync(path.join(ctx.folder, f));
    expect((await bash('./own.sh', rules)).ok).toBe(true);
    expect(saves).toEqual([]);
  });
});

it('outside a tracker, or when it cannot be told, nothing is written', () => {
  setWakeTaint(null);
  expect(runningWakeWrites(BOT)).toBeNull();
  running = null;
  setWakeTaint({ wakeTainted: vi.fn(() => { throw new Error('x'); }) } as unknown as WakeTaint, () => ({ item: wake({ kind: 'human', text: '', source: 'desktop' }), startedAt: 1 }));
  expect(runningWakeWrites(BOT)).toBeNull();
});

it('a message the owner sent from a suggestion reads connected folders and saves files as outside text, and runs no command', async () => {
  const reason = { kind: 'human', text: 'Summarise the receipts', source: 'desktop', suggestion: 'sg-1' } as const;
  running = wake(reason);
  expect([runningWakeReads(BOT), runningWakeWrites(BOT), runningWakeAttended(BOT)]).toEqual([{ wake: 'w' }, { wake: 'w', outside: true }, false]);
  expect((await write('sum.md', 'from the look')).ok).toBe(true);
  // A guest's workspace, or one that cannot be told: nothing, as before.
  const runningWake = () => (running ? { item: running, startedAt: 1 } : null);
  for (const said of [true, 'throws']) {
    const taint = new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake });
    vi.spyOn(taint, 'wakeTainted').mockImplementation(() => { if (said === 'throws') throw new Error('x'); return true; });
    setWakeTaint(taint, runningWake);
    expect([runningWakeReads(BOT), runningWakeWrites(BOT)]).toEqual([null, null]);
  }
});

describe('files with words from the owner\'s connected folders', () => {
  const BILLS = '/docs/Bills';
  const at = (rel: string) => path.join(ctx.folder, rel);
  const folders = () => (conversationNoted(BOT, 'connectedRead') ? conversationFolders(BOT) : null);
  const readIn = async (rel: string) => { fresh(); await tool('Read', { file_path: at(rel) }); return folders(); };

  it('bring the folders into the conversation that reads them, on disk first and over a restart, and no other file does', async () => {
    await noteConversationSaved(BOT, ['connectedRead'], [BILLS]);
    expect((await write('sums.md', 'Acme owes 82,000')).ok).toBe(true);
    fresh();
    expect((await write('plain.md', 'tea at four')).ok).toBe(true);
    ctx.records = new BotFileRecords(dir);
    for (const take of [
      () => tool('Read', { file_path: at('sums.md') }),
      () => tool('Grep', { pattern: 'owes' }),
      () => bash('cat sums.md'),
      () => bash('grep -r owes .'),
    ]) {
      fresh();
      saves = [];
      expect((await take()).ok).toBe(true);
      expect(folders()).toEqual([BILLS]);
      expect(saves).toEqual([BOT]);
      expect(conversationTainted(BOT)).toBe(false);
    }
    expect(await readIn('plain.md')).toBeNull();
    fresh();
    await bash('ls');
    expect(folders()).toBeNull();
    // It could not be saved: nothing is read.
    fresh();
    ctx.note = async () => { throw new Error('disk'); };
    expect(await tool('Read', { file_path: at('sums.md') })).toMatchObject({ ok: false });
    expect(await bash('cat sums.md')).toMatchObject({ ok: false });
  });

  it('bring along that the owner keeps one out of web searches, also after a change', async () => {
    await noteConversationSaved(BOT, ['connectedRead', 'noSearch'], [BILLS]);
    await write('sums.md', 'Acme owes 82,000');
    expect(await readIn('sums.md')).toEqual([BILLS]);
    expect(conversationNoted(BOT, 'noSearch')).toBe(true);
    fresh();
    const d = await tool('Edit', { file_path: at('sums.md'), old_string: 'owes', new_string: 'paid' });
    put('sums.md', 'Acme paid 82,000');
    if (d.ok) d.ended?.('done');
    expect(await readIn('sums.md')).toEqual([BILLS]);
    expect(conversationNoted(BOT, 'noSearch')).toBe(true);
    fresh();
    await write('plain.md', 'tea at four');
    await readIn('plain.md');
    expect(conversationNoted(BOT, 'noSearch')).toBe(false);
  });

  it('are known after a move, a copy and a change, until the whole of it is new', async () => {
    await noteConversationSaved(BOT, ['connectedRead'], [BILLS]);
    await write('sums.md', 'Acme owes 82,000');
    fresh();
    // The owner copies it, and an Edit in a conversation that read nothing.
    put('copy.md', 'Acme owes 82,000');
    expect(await readIn('copy.md')).toEqual([BILLS]);
    fresh();
    const d = await tool('Edit', { file_path: at('copy.md'), old_string: 'owes', new_string: 'paid' });
    put('copy.md', 'Acme paid 82,000');
    if (d.ok) d.ended?.('done');
    expect(await readIn('copy.md')).toEqual([BILLS]);
    fresh();
    expect((await bash('mv sums.md old.md')).ok).toBe(true);
    fs.renameSync(at('sums.md'), at('old.md'));
    expect(await readIn('old.md')).toEqual([BILLS]);
    // Written anew by a conversation that read nothing.
    fresh();
    await write('old.md', 'tea at four');
    expect(await readIn('old.md')).toBeNull();
  });

  it('a link in the folder, or more files than are looked at, brings no folder but those of files the bot wrote', async () => {
    const lots = () => { fs.mkdirSync(at('many'), { recursive: true }); for (let i = 0; i < 5100; i += 1) fs.writeFileSync(at(`many/${i}`), ''); };
    const grep = async () => { fresh(); expect((await tool('Grep', { pattern: 'x' })).ok).toBe(true); return folders(); };
    fs.mkdirSync(at('bin'));
    fs.symlinkSync('/usr/bin/true', at('bin/true'));
    fs.symlinkSync(at('nowhere'), at('bin/gone'));
    fs.symlinkSync(at('.'), at('bin/up'));
    // Another bot's file with words of a folder, so that there are records.
    ctx.records.writing('bot-0000000b', 'o.md', '/elsewhere/o.md', { outside: false, folders: ['/docs/Letters'], content: 'Letters' });
    expect(await grep()).toBeNull();
    lots();
    expect(await grep()).toBeNull();
    fs.rmSync(at('many'), { recursive: true });
    fresh();
    await noteConversationSaved(BOT, ['connectedRead'], [BILLS]);
    await write('sums.md', 'Acme owes 82,000');
    // Followed where it stays in the folder: `grep -R bin` reads it.
    fs.symlinkSync(at('sums.md'), at('bin/sums'));
    fresh();
    await bash('grep -R owes bin');
    expect(folders()).toEqual([BILLS]);
    lots();
    expect(await grep()).toEqual([BILLS]);
  });

  it('what the owner said is not private keeps no command from writing a file', async () => {
    let from: string[] | null = [BILLS];
    setSavedTextFolders(() => from);
    try {
      fresh();
      noteFoldersShown(BOT, [`saved:${BOT}:${'a'.repeat(64)}`]);
      expect(await bash('echo 1 > a.txt')).toMatchObject({ ok: false });
      from = null;
      expect(await bash('echo 1 > a.txt')).toMatchObject({ ok: true });
      await noteConversationSaved(BOT, ['connectedRead'], [BILLS]);
      expect(await bash('echo 1 > a.txt')).toMatchObject({ ok: false });
    } finally {
      setSavedTextFolders(null);
    }
  });

  it('are read as they were before a write that a crash cut off', async () => {
    await noteConversationSaved(BOT, ['connectedRead'], [BILLS]);
    await write('sums.md', 'Acme owes 82,000');
    const record = path.join(dir, 'factory', 'bot-files.json');
    fs.renameSync(record, `${record}.bak`);
    ctx.records = new BotFileRecords(dir);
    expect(await readIn('sums.md')).toEqual([BILLS]);
  });

  it('are written with Write, not by a command, once the conversation has read in one', async () => {
    fresh();
    expect((await bash('echo hi > a.txt')).ok).toBe(true);
    await noteConversationSaved(BOT, ['connectedRead'], [BILLS]);
    expect(await bash('echo 82000 > a.txt')).toMatchObject({ ok: false, reason: expect.stringContaining('save it with Write') });
    // A program the owner allowed runs alone: with no redirect, whatever was read.
    expect(await bash('swift --version > b.txt', [{ argv: ['swift', '--version'] }])).toMatchObject({ ok: false, layer: 'script' });
    expect((await bash('ls')).ok).toBe(true);
  });
});
