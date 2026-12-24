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
import { __resetConversationMarksForTesting, holdSignedInForWake, markConversation, setConversationMarkSaver, startConversation } from '../conversationMarks';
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
  if (d.ok) { put(rel, content); d.ended?.(); }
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
  ctx = { botId: BOT, folder: path.join(dir, 'bots', 'Desk'), hidden: path.join(dir, 'hidden'), records: new BotFileRecords(dir) };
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
    expect((await tool('Edit', { file_path: path.join(ctx.folder, 'list.md'), old_string: 'one', new_string: 'two' })).ok).toBe(true);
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

describe('paths', () => {
  it('a relative path, or one claude put under the session\'s cwd, is the work folder\'s; old files stay readable', async () => {
    const real = put('a.md', 'x');
    for (const p of ['a.md', './a.md', path.join(ctx.hidden, 'a.md'), real]) expect(await tool('Read', { file_path: p }), p).toMatchObject({ ok: true, input: { file_path: real } });
    expect(await tool('Write', { file_path: path.join(ctx.hidden, 'new', 'b.md'), content: '' })).toMatchObject({ ok: true, input: { file_path: path.join(ctx.folder, 'new', 'b.md') } });
    fs.writeFileSync(path.join(ctx.hidden, 'before.md'), 'x');
    expect(await tool('Read', { file_path: path.join(ctx.hidden, 'before.md') })).toMatchObject({ ok: true, input: { file_path: path.join(ctx.hidden, 'before.md') } });
    fs.mkdirSync(path.join(ctx.hidden, 'research'));
    fs.writeFileSync(path.join(ctx.hidden, 'research', 'mail.md'), 'x');
    for (const p of [path.join(ctx.hidden, 'research', 'mail.md')]) expect((await tool('Read', { file_path: p })).ok && fs.existsSync(path.join(ctx.folder, 'research', 'mail.md'))).toBe(false);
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

  it.each(['cat news.md > x.md', 'cat news.md | sort >> x.md', 'mv news.md b.md; cat b.md', 'cp news.md b.md && cat b.md', 'nl news.md', 'diff news.md own.md', 'cat news.md && mkdir y'])('%s does not run', async (line) => {
    expect(await bash(line)).toMatchObject({ ok: false, layer: 'outside' });
    expect(saves).toEqual([]);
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
