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
import { decideBotFileTool, runsOnOpen, settleBotCommand, touchesWorkFolders, type BotFilesContext } from '../botFiles';
import { __resetConversationMarksForTesting, holdSignedInForWake, markConversation, setConversationMarkSaver, startConversation, heldBack, takeMarkRefusals } from '../conversationMarks';
import { WakeTaint, runningWakeAttended, runningWakeWrites, setWakeTaint } from '../wakeTaint';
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
    expect([runningWakeWrites(BOT), runningWakeAttended(BOT)]).toEqual(['outside', false]);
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
    for (const reason of [{ kind: 'routine', routineId: 'r', dueAt: 1 }, { kind: 'look', slot: 1 }, { kind: 'guest', guestId: 'g', guestName: 'G', cardId: 'c', text: 't' }, { kind: 'mention', cardId: 'c', handoffId: 'h', fromBotId: 'b' }] as WakeReason[]) {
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
  expect(runningWakeWrites(BOT)).toBe('no');
  running = null;
  setWakeTaint({ wakeTainted: vi.fn(() => { throw new Error('x'); }) } as unknown as WakeTaint, () => ({ item: wake({ kind: 'human', text: '', source: 'desktop' }), startedAt: 1 }));
  expect(runningWakeWrites(BOT)).toBe('no');
});
