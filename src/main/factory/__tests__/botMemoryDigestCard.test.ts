// What the owner answers to a digest: what is saved and how it is taken back,
// what is left out or waits on, and how often it asks at all.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({ full: false }));
vi.mock('../botMemoryDigest', async (importOriginal) => {
  const real = await importOriginal<typeof import('../botMemoryDigest')>();
  return { ...real, writeDigestState: (...a: Parameters<typeof real.writeDigestState>) => { if (disk.full) throw new Error('busy'); real.writeDigestState(...a); } };
});

import type { BotProfile } from '../../../shared/bot';
import { MEMORY_LIMITS, type MemoryTarget } from '../../../shared/botMemory';
import { MEMORY_DIGEST_LIMITS as L, type DigestAnswerResult, type DigestOp } from '../../../shared/botMemoryDigest';
import { memoryDigestOn } from '../../../shared/factorySettings';
import { loadBotMemory, memoryFile, readHistoryView, readMemoryView, removeMemoryEntry, saveOwnerEntry, serializeEntries, undoHistoryRow, updateMemory } from '../botMemory';
import { MEMORY_DIGEST_FILENAME, entryHash, readDigestState, skipHash, writeDigestState, type WaitingLine } from '../botMemoryDigest';
import { DigestCard, messageStart, type DigestCardDeps } from '../botMemoryDigestCard';
import { readRemovedNotes } from '../botMemoryRemoved';

const BOT = 'bot-0a1b2c3d';
const OTHER = 'bot-0000000b';
const NOW = Date.now();
let dir = '';
let now = NOW;
let bots: string[] = [];

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-digest-card-')); now = NOW; bots = [BOT, OTHER]; disk.full = false; });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function write(target: MemoryTarget, entries: string[], botId = BOT): void {
  const f = memoryFile(dir, target, botId)!;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, serializeEntries(entries));
}
const list = (target: MemoryTarget, botId = BOT) => readMemoryView(dir, target, botId).entries;
const state = () => readDigestState(dir, now);

function line(id: string, op: DigestOp, target: MemoryTarget, over: { text?: string; entry?: string; botId?: string } = {}): WaitingLine {
  return { id, h: skipHash({ op, target, ...over }), botId: over.botId ?? BOT, op, target, ...(over.text ? { text: over.text } : {}), ...(over.entry ? { entry: entryHash(over.entry) } : {}), from: { cardId: 'c1' }, at: NOW - 1000 };
}

function card(lines: WaitingLine[], over: Partial<DigestCardDeps> = {}) {
  writeDigestState(dir, { version: 1, lastNight: '2027-01-02', waiting: { at: NOW, lines } });
  let n = 0;
  const post = vi.fn((): string | null => `card-${(n += 1)}`);
  const close = vi.fn();
  const saved = vi.fn();
  const c = new DigestCard({
    wmuxDir: () => dir, now: () => now,
    bot: (id) => (bots.includes(id) ? ({ id, name: id === BOT ? 'Dev' : 'Ops', workspaceId: 'ws-1' } as BotProfile) : null),
    words: () => 'I prefer short answers.', items: () => null, post, close, open: () => [], record: () => () => true, saved, ...over,
  });
  c.refresh();
  return { c, post, close, saved };
}
const answer = (c: DigestCard, ...lines: Array<{ id: string; text?: string }>): DigestAnswerResult => c.answer({ at: NOW, lines });

describe('the card', () => {
  it('is posted once, in the 1:1 of the bot with the most lines, and shows what each line is about', () => {
    write('user', ['Prefers long answers.']);
    const { c, post } = card([line('1', 'replace', 'user', { text: 'Prefers short answers.', entry: 'Prefers long answers.' }), line('2', 'add', 'memory', { text: 'A', botId: OTHER }), line('3', 'add', 'memory', { text: 'B', botId: OTHER })]);
    c.refresh();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ id: OTHER }), 3);
    expect(c.read()).toMatchObject({ ok: true, at: NOW, lines: [
      { id: '1', op: 'replace', target: 'user', botName: 'Dev', text: 'Prefers short answers.', entry: 'Prefers long answers.', from: { kind: 'message', words: 'I prefer short answers.' } },
      { id: '2', botName: 'Ops' }, { id: '3' },
    ] });
  });

  it('nothing is written before the answer; only the ticked lines after it, in the owner\'s words', () => {
    write('people', ['Kim: a client.']);
    const { c, close, saved } = card([line('1', 'add', 'user', { text: 'Prefers short answers.' }), line('2', 'add', 'memory', { text: 'Uses pnpm.' }), line('3', 'drop', 'people', { entry: 'Kim: a client.' })]);
    expect([list('user'), list('memory'), list('people')]).toEqual([[], [], ['Kim: a client.']]);
    expect(answer(c, { id: '1', text: 'Prefers very short answers.' }, { id: '3' })).toEqual({ ok: true, saved: 2, left: [] });
    expect([list('user'), list('memory'), list('people')]).toEqual([['Prefers very short answers.'], [], []]);
    expect(saved.mock.calls).toEqual([[BOT, 'people', 'Kim: a client.', undefined], [BOT, 'user', undefined, 'Prefers very short answers.']]);
    expect(close).toHaveBeenCalledWith({ workspaceId: 'ws-1', id: 'card-1', botId: BOT });
    expect(state().waiting).toBeUndefined();
    expect(state().skipped).toEqual([{ h: skipHash({ op: 'add', target: 'memory', text: 'Uses pnpm.' }), at: NOW }]);
    // Answered already, or from another night.
    expect(answer(c, { id: '2' })).toMatchObject({ ok: false });
    expect(list('memory')).toEqual([]);
  });

  it('each kind of line can be taken back, in every list, and no bot reads what it took out', () => {
    for (const target of ['memory', 'user', 'people'] as const) {
      write(target, ['Old one.', 'Gone soon.']);
      const { c } = card([line('1', 'replace', target, { text: 'New one.', entry: 'Old one.' }), line('2', 'drop', target, { entry: 'Gone soon.' }), line('3', 'add', target, { text: 'Third.' })]);
      expect(answer(c, { id: '1' }, { id: '2' }, { id: '3' })).toEqual({ ok: true, saved: 3, left: [] });
      expect(list(target)).toEqual(['New one.', 'Third.']);
      expect(readRemovedNotes(dir, BOT, Date.now(), list('memory'))).toEqual([]);
      expect(loadBotMemory(dir, { botId: BOT, workspaceId: 'ws-1' })).not.toMatch(/Old one|Gone soon/);
      for (let i = 0; i < 3; i += 1) {
        const row = readHistoryView(dir, BOT, target).find((r) => r.kind === 'card' && r.undoable)!;
        expect(undoHistoryRow(dir, BOT, row.id, target)).toMatchObject({ ok: true });
      }
      expect([...list(target)].sort()).toEqual(['Gone soon.', 'Old one.']);
      write(target, []);
    }
  });

  it('what the owner then removes by hand is gone for good, with what a line had replaced', () => {
    write('user', ['Lives at 1 Main St.']);
    const { c } = card([line('1', 'replace', 'user', { text: 'Lives in Seoul.', entry: 'Lives at 1 Main St.' })]);
    answer(c, { id: '1' });
    removeMemoryEntry(dir, 'user', BOT, 0, 'Lives in Seoul.');
    const all = ['factory', 'factory/bot-memory'].flatMap((d) => fs.readdirSync(path.join(dir, d), { withFileTypes: true }).filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(dir, d, f.name), 'utf8'))).join('\n');
    expect(all).not.toMatch(/Main St|Lives in Seoul/);
  });

  it('a line whose entry changed since is left out and said; the others are saved', () => {
    write('user', ['Prefers long answers.']);
    const lines = [line('1', 'replace', 'user', { text: 'Prefers short answers.', entry: 'Prefers long answers.' }), line('2', 'add', 'user', { text: 'Likes tea.' })];
    // The window leaves it out of what it sends: not the owner's no.
    const first = card(lines);
    saveOwnerEntry(dir, 'user', BOT, 'Prefers lists.', 'Prefers long answers.');
    expect(answer(first.c)).toEqual({ ok: true, saved: 0, left: [{ id: '1', why: 'changed' }] });
    expect(state().skipped).toEqual([{ h: lines[1].h, at: NOW }]);
    expect(state().skips).toBeUndefined();
    const { c, close } = card(lines);
    expect(c.read()).toMatchObject({ lines: [{ id: '1', gone: true }, { id: '2' }] });
    expect(answer(c, { id: '1' }, { id: '2' })).toEqual({ ok: true, saved: 1, left: [{ id: '1', why: 'changed' }] });
    expect(list('user')).toEqual(['Prefers lists.', 'Likes tea.']);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('finds an entry the owner reads without its hidden characters', () => {
    write('user', ['Prefers\u00ad long answers.']);
    const { c } = card([line('1', 'replace', 'user', { text: 'Prefers short answers.', entry: 'Prefers long answers.' })]);
    expect(c.read()).toMatchObject({ lines: [{ entry: 'Prefers long answers.' }] });
    expect(answer(c, { id: '1' })).toEqual({ ok: true, saved: 1, left: [] });
    expect(list('user')).toEqual(['Prefers short answers.']);
  });

  it('a bot with an older reading does not write over an approved line; what Undo brings back is the owner\'s', () => {
    write('memory', ['Uses npm.']);
    const { c } = card([line('1', 'replace', 'memory', { text: 'Uses pnpm.', entry: 'Uses npm.' })]);
    answer(c, { id: '1' });
    expect(updateMemory(dir, 'memory', BOT, { action: 'replace', match: 'Uses', text: 'Uses yarn.' })).toMatchObject({ ok: false, code: 'changed' });
    const row = readHistoryView(dir, BOT)[0];
    expect(undoHistoryRow(dir, BOT, row.id)).toMatchObject({ ok: true, ownersBack: ['Uses npm.'] });
  });

  it('an answer whose record cannot be written stands, and is written later', () => {
    const { c, close } = card([line('1', 'add', 'user', { text: 'Likes tea.' })]);
    disk.full = true;
    expect(answer(c, { id: '1' })).toEqual({ ok: true, saved: 1, left: [] });
    disk.full = false;
    expect(close).toHaveBeenCalledTimes(1);
    expect(c.read()).toEqual({ ok: true, at: null, lines: [] });
    c.refresh();
    expect(state().waiting).toBeUndefined();
  });

  it('a line that does not fit or holds a key waits on, and can be changed', () => {
    write('people', ['x'.repeat(MEMORY_LIMITS.PEOPLE_CHARS - 20)]);
    const { c, close } = card([line('1', 'add', 'people', { text: 'Park: a designer we work with.' }), line('2', 'add', 'user', { text: 'Likes tea.' }), line('3', 'add', 'memory', { text: 'Never shown.' })]);
    const res = answer(c, { id: '1' }, { id: '2', text: `The token is ghp_${'a1B2'.repeat(9)}` });
    expect(res).toMatchObject({ ok: true, saved: 0, left: [{ id: '1', why: 'full', over: expect.any(Number) }, { id: '2', why: 'key' }] });
    expect(close).not.toHaveBeenCalled();
    expect(c.read()).toMatchObject({ lines: [{ id: '1' }, { id: '2' }] });
    expect(fs.readFileSync(path.join(dir, 'factory', MEMORY_DIGEST_FILENAME), 'utf8')).not.toContain('ghp_');
    expect(answer(c, { id: '1', text: 'Park: design.' }, { id: '2' })).toEqual({ ok: true, saved: 2, left: [] });
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('how often it asks', () => {
  const one = () => [line('1', 'add', 'user', { text: 'Likes tea.' })];

  it('two cards in a row with nothing saved make a week\'s pause; a saved line starts over', () => {
    answer(card(one()).c);
    expect(state()).toMatchObject({ skips: 1 });
    expect(state().pausedUntil).toBeUndefined();
    writeDigestState(dir, { ...state(), waiting: { at: NOW, lines: one() } });
    const again = new DigestCard({ ...(card(one()).c as unknown as { deps: DigestCardDeps }).deps });
    writeDigestState(dir, { version: 1, skips: 1, waiting: { at: NOW, lines: one() } });
    answer(again);
    expect(state().pausedUntil).toBe(NOW + L.PAUSE_MS);
    writeDigestState(dir, { version: 1, skips: 1, waiting: { at: NOW, lines: one() } });
    answer(again, { id: '1' });
    expect(state().skips).toBeUndefined();
    expect(state().pausedUntil).toBeUndefined();
  });

  it('a card nobody answered for a day is closed and counts as skipped, but not under an open dialog', () => {
    const ref = { workspaceId: 'ws-1', id: 'card-1', botId: BOT };
    const { c, close } = card(one(), { open: () => (now > NOW ? [ref] : []) });
    now = NOW + L.WAIT_MS + 1;
    expect(c.read()).toMatchObject({ at: NOW, lines: [{ id: '1' }] });
    c.refresh();
    expect(c.read()).toMatchObject({ at: NOW });
    expect(close).not.toHaveBeenCalled();
    now += 60 * 60_000;
    c.refresh();
    expect(c.read()).toEqual({ ok: true, at: null, lines: [] });
    expect(close).toHaveBeenCalledWith(ref);
    expect(state()).toMatchObject({ skips: 1, skipped: [{ h: one()[0].h }] });
    now += L.SKIPPED_MS + 1;
    expect(state().skipped).toBeUndefined();
  });

  it('a deleted bot takes its lines along; the card moves when it was in its chat', () => {
    const { c, post, close } = card([line('1', 'add', 'memory', { text: 'A' }), line('2', 'add', 'memory', { text: 'B' }), line('3', 'add', 'memory', { text: 'C', botId: OTHER })]);
    bots = [OTHER];
    c.botRemoved(BOT);
    expect(close).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ id: OTHER }), 1);
    expect(state().waiting).toMatchObject({ lines: [{ id: '3' }], card: { id: 'card-2', botId: OTHER } });
    bots = [];
    c.botRemoved(OTHER);
    expect(state().waiting).toBeUndefined();
  });

  it('some lines saved and the rest skipped later is no card for nothing', () => {
    write('people', ['x'.repeat(MEMORY_LIMITS.PEOPLE_CHARS - 20)]);
    const { c } = card([...one(), line('2', 'add', 'people', { text: 'Park: a designer we work with.' })]);
    answer(c, { id: '1' }, { id: '2' });
    // Another bot is deleted meanwhile.
    writeDigestState(dir, { ...state(), readTo: { [OTHER]: 1 } });
    c.botRemoved(OTHER);
    expect(answer(c)).toEqual({ ok: true, saved: 0, left: [] });
    expect(state().skips).toBeUndefined();
  });

  it('closes a card that no longer asks anything, and posts none it could not remember', () => {
    const stray = { workspaceId: 'ws-1', id: 'stray', botId: BOT };
    const { c, close, post } = card(one(), { open: () => [stray, { ...stray, id: 'card-1' }] });
    close.mockClear();
    c.refresh();
    expect(close.mock.calls).toEqual([[stray]]);
    writeDigestState(dir, { version: 1, waiting: { at: NOW, lines: one() } });
    post.mockClear();
    disk.full = true;
    expect(() => c.refresh()).toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('an unreadable state file holds no tidy-up', () => {
    const { c } = card(one());
    fs.writeFileSync(path.join(dir, 'factory', MEMORY_DIGEST_FILENAME), '{');
    expect(c.holds(BOT)).toBe(false);
  });

  it('holds the tidy-up only for notes a waiting line changes', () => {
    write('memory', ['Old.']);
    const { c } = card([line('1', 'replace', 'memory', { text: 'New.', entry: 'Old.' }), line('2', 'add', 'memory', { text: 'B', botId: OTHER })]);
    expect([c.holds(BOT), c.holds(OTHER)]).toEqual([true, false]);
    answer(c);
    expect(c.holds(BOT)).toBe(false);
  });

  it('on with the subscription, off with an API key, unless the owner said otherwise', () => {
    expect([memoryDigestOn(null), memoryDigestOn({}), memoryDigestOn({ claudeAuth: 'apiKey' })]).toEqual([true, true, false]);
    expect([memoryDigestOn({ memoryDigest: false }), memoryDigestOn({ claudeAuth: 'apiKey', memoryDigest: true })]).toEqual([false, true]);
  });

  it('names a message by its start', () => {
    expect(messageStart({ title: 't', body: 'a\n\n b' })).toBe('a b');
    expect(messageStart({ title: 'x'.repeat(200) })).toHaveLength(120);
  });
});
