// What a bot's room_search finds besides the chats: its own work items
// (main/factory/savedSearch.ts), in which turns, with which marks, and nothing
// that a person removed.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotBinding, BotProfile } from '../../../../shared/bot';
import type { RpcContext } from '../../../../shared/rpc';
import type { WakeItem } from '../../../../shared/wake';
import { WORK_ITEM_LIMITS, type WorkItem, type WorkItemStatus } from '../../../../shared/botWorkItem';
import type { RoomSearchResult, ThreadId } from '../../../../shared/room';
import { BotWorkItemStore, botAdd, botLink, botUpdate, ownerStatus, setBotWorkItemStore, workItemsFile } from '../../../factory/botWorkItems';
import { WORK_ITEM_TEXT_REFUSAL, workItemTextRefusal } from '../../../factory/botWorkItemsModule';
import { __resetConversationMarksForTesting, conversationFolders, conversationMarks, conversationTainted, setConversationMarkSaver, setSavedTextFolders, startConversation } from '../../../factory/conversationMarks';
import { setHandoffRouter, type HandoffRouter } from '../../../factory/handoffRouter';
import { RoomWriter, type FactoryRoomPorts, type RunningWake } from '../../../factory/roomWriter';
import { savedElsewhere } from '../../../factory/rememberedTexts';
import { getSavedFrom } from '../../../factory/savedFrom';
import { SAVED_MAX } from '../../../factory/savedSearch';
import { __resetRedactedSecretsForTesting, setRedactedSecrets } from '../../../factory/secretRedaction';
import { WakeTaint, setWakeTaint } from '../../../factory/wakeTaint';
import { forgetRemovedBot } from '../bot.rpc';
import { handleRoomSearch, readsGroupChat, type RoomHandlerDeps } from '../room.rpc';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false, on: vi.fn() }, ipcMain: { handle: vi.fn(), on: vi.fn() } }));

const DAY = 86_400_000;
const WS = 'ws1';
const CLEAN = { tainted: false, signedIn: false };
const profile = (n: number): BotProfile => ({ id: `bot-0000000${n}`, workspaceId: WS, role: 'lead', name: `b${n}`, engine: { kind: 'claude-sdk' }, enabled: true } as BotProfile);
const [A, B] = [profile(1), profile(2)];
const asBot = (b: BotProfile): RpcContext => ({ origin: 'local', bot: { workspaceId: WS, botId: b.id, role: b.role } as BotBinding });

let dir = '';
let items: BotWorkItemStore;
let clock: number;
let writer: RoomWriter;
let wake: RunningWake | null;
let ports: Partial<FactoryRoomPorts>;
let deps: RoomHandlerDeps;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-saved-'));
  clock = Date.now();
  items = new BotWorkItemStore(dir, () => clock);
  setBotWorkItemStore(items);
  setSavedTextFolders((o) => getSavedFrom(dir).foldersOf(o));
  wake = { wakeId: 'w-1', attempt: 1, reasonKind: 'human' };
  ports = { bots: { listEnabled: () => [A, B], get: (id) => [A, B].find((b) => b.id === id) ?? null }, currentWake: () => wake, currentWakeThread: () => null };
  writer = new RoomWriter({ dir: path.join(dir, 'factory', 'rooms'), log: () => undefined, readsGroup: (ws, t, id, at) => readsGroupChat(ports, ws, t, id, at) });
  deps = { writer: () => writer, ports: () => ports, wmuxDir: () => dir, signedIn: () => false, guestWake: () => false };
  setConversationMarkSaver(async () => undefined);
  for (const b of [A, B]) startConversation(b.id, CLEAN, { fresh: true });
});

afterEach(() => {
  setBotWorkItemStore(null);
  setHandoffRouter(null);
  setWakeTaint(null);
  setSavedTextFolders(null);
  __resetConversationMarksForTesting();
  __resetRedactedSecretsForTesting();
  fs.rmSync(dir, { recursive: true, force: true });
});

const find = (query: string, more: object = {}, by = A) => handleRoomSearch({ query, ...more }, asBot(by), deps) as Promise<RoomSearchResult>;
const numbers = (r: RoomSearchResult): number[] => (r.saved ?? []).map((h) => h.n);
/** An item written `days` ago and, with a closing status, closed then. */
async function add(title: string, note?: string, opts: { days?: number; status?: WorkItemStatus; by?: BotProfile } = {}): Promise<number> {
  const real = clock;
  clock = Date.now() - (opts.days ?? 0) * DAY;
  const id = (opts.by ?? A).id;
  const made = await items.mutate(id, 'bot', (file, now) => botAdd(file, { title, ...(note ? { note } : {}) }, undefined, now));
  if (!made.ok || !('item' in made)) throw new Error('not added');
  const { n } = made.item;
  if (opts.status) expect(await items.mutate(id, 'bot', (file, now) => botUpdate(file, n, {}, opts.status, () => null, now))).toMatchObject({ ok: true });
  clock = real;
  return n;
}
/** The items file as it was before words had a stamp. */
function unstamp(): void {
  const file = workItemsFile(dir, A.id)!;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { items: WorkItem[] };
  for (const i of raw.items) delete i.textFrom;
  fs.writeFileSync(file, JSON.stringify(raw));
  items = new BotWorkItemStore(dir, () => clock);
  setBotWorkItemStore(items);
}

describe('a bot\'s search finds its work items', () => {
  it('open ones and those closed lately, by every word in one of them, the latest first, with their date', async () => {
    const closed = await add('주문 목록 속도 개선', '인덱스를 추가했다', { days: 50, status: 'done' });
    const open = await add('주문 목록 다시 보기', '속도가 또 느리다', { days: 3 });
    await add('주문 목록', undefined, { days: 2 });
    await add('The speed of something else', undefined, { days: 1 });
    await add('주문 목록 속도', undefined, { by: B });
    // The endings are those of the chats' search.
    const r = await find('주문은 목록에서 속도를');
    expect(numbers(r)).toEqual([open, closed]);
    expect(r.saved).toMatchObject([
      { from: 'work_item', status: 'planned', title: '주문 목록 다시 보기', snippet: expect.stringContaining('또 느리다') },
      { from: 'work_item', status: 'done', title: '주문 목록 속도 개선' },
    ]);
    expect(Math.round((Date.now() - r.saved![1].at) / DAY)).toBe(50);
    expect(r).not.toHaveProperty('moreSaved');
    expect(r).not.toHaveProperty('note');
    // None: no list. Another bot has its own.
    expect(await find('nowhere')).not.toHaveProperty('saved');
    expect(numbers(await find('주문 목록 속도', {}, B))).toEqual([1]);
    // The owner's own search is of the chats alone.
    expect(handleRoomSearch({ query: '주문', workspaceId: WS }, { origin: 'local', operator: true, firstParty: true }, deps)).not.toHaveProperty('saved');
  });

  it('at most so many, which it says, beside the first page of the chats alone', async () => {
    for (let i = 0; i <= SAVED_MAX; i += 1) await add(`plum ${i}`, undefined, { days: 20 - i });
    writer.append({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: 'plum one' });
    writer.append({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: 'plum two' });
    const first = await find('plum', { limit: 1 });
    expect(numbers(first)).toEqual([6, 5, 4, 3, 2]);
    expect(first).toMatchObject({ moreSaved: true, hasMore: true, hits: [{ title: 'plum two' }] });
    const next = await find('plum', { limit: 1, before: first.nextBefore });
    expect(next.hits.map((h) => h.title)).toEqual(['plum one']);
    expect(next).not.toHaveProperty('saved');
    expect(next).not.toHaveProperty('moreSaved');
  });

  it('not one closed longer ago than the item tool tells of', async () => {
    await add('plum old', undefined, { days: WORK_ITEM_LIMITS.closedDays + 1, status: 'done' });
    const kept = await add('plum new', undefined, { days: WORK_ITEM_LIMITS.closedDays - 1, status: 'done' });
    expect(numbers(await find('plum'))).toEqual([kept]);
  });

  it('with the link of its question card, where the room still has that card', async () => {
    const n = await add('plum order');
    const card = writer.append({ workspaceId: WS, kind: 'question', actor: { kind: 'bot', workspaceId: WS, botId: A.id }, title: 'Which one?' })!;
    let asked: string | null = card.id;
    setHandoffRouter({ questionCard: (id: string) => (id === 'h-1' ? asked : null), get: () => null } as unknown as HandoffRouter);
    expect((await find('plum')).saved![0]).not.toHaveProperty('link');
    await items.mutate(A.id, 'bot', (file, now) => botLink(file, n, { kind: 'ask', id: 'h-1' }, now));
    expect((await find('plum')).saved).toMatchObject([{ n, link: `wmux:message/${card.id}` }]);
    asked = 'gone';
    expect((await find('plum')).saved![0]).not.toHaveProperty('link');
  });

  it('as waiting for the owner only while its question is open', async () => {
    const n = await add('plum order');
    let status = 'delivered';
    setHandoffRouter({ questionCard: () => null, get: () => ({ status }) } as unknown as HandoffRouter);
    await items.mutate(A.id, 'bot', (file, now) => botLink(file, n, { kind: 'ask', id: 'h-1' }, now));
    expect(await items.mutate(A.id, 'bot', (file, now) => botUpdate(file, n, {}, 'needs_you', () => true, now))).toMatchObject({ ok: true });
    expect((await find('plum')).saved).toMatchObject([{ n, status: 'needs_you' }]);
    status = 'done';
    expect((await find('plum')).saved).toMatchObject([{ n, status: 'working' }]);
  });

  it('says so when the items cannot be read, and gives the chats', async () => {
    writer.append({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: 'plum' });
    fs.mkdirSync(path.dirname(workItemsFile(dir, A.id)!), { recursive: true });
    fs.writeFileSync(workItemsFile(dir, A.id)!, '{"torn');
    expect(await find('plum')).toMatchObject({ hits: [{ title: 'plum' }], note: expect.stringContaining('work items cannot be read') });
  });

  it('by no stored secret\'s value, and with it masked', async () => {
    await add('plum token is hunter2-abcdef', 'and again hunter2-abcdef');
    setRedactedSecrets([{ name: 'API_TOKEN', value: 'hunter2-abcdef' }]);
    expect(await find('hunter2-abcdef')).not.toHaveProperty('saved');
    const r = await find('plum');
    expect(r.saved).toMatchObject([{ title: 'plum token is [secret:API_TOKEN]' }]);
    expect(JSON.stringify(r)).not.toContain('hunter2');
  });
});

describe('the turns it does so in', () => {
  const only = { note: expect.stringContaining('only the chats are searched') };

  it('not in one a guest started, in none wmux cannot tell, and not in a look around', async () => {
    await add('plum');
    writer.append({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: 'plum' });
    const ways: Array<() => void> = [
      () => { deps.guestWake = () => true; },
      () => { deps.guestWake = () => 'unknown'; },
      () => { deps.guestWake = () => { throw new Error('no tracker'); }; },
      () => { deps.guestWake = () => false; wake = { wakeId: 'w-1', attempt: 1, reasonKind: 'look' }; },
    ];
    for (const way of ways) {
      way();
      const r = await find('plum');
      expect(r).toMatchObject({ hits: [{ title: 'plum' }], ...only });
      expect(r).not.toHaveProperty('saved');
    }
    wake = null;
    expect(await find('plum')).not.toHaveProperty('saved');
    wake = { wakeId: 'w-1', attempt: 1, reasonKind: 'human' };
    expect(numbers(await find('plum'))).toEqual([1]);
  });

  it.each(['files', 'page'] as const)('not in one that new %s started', async (by) => {
    await add('plum');
    wake = { wakeId: 'w-1', attempt: 1, reasonKind: 'routine' };
    expect(numbers(await find('plum'))).toEqual([1]);
    const item = { id: 'w-1', botId: A.id, workspaceId: WS, reason: { kind: 'routine', routineId: 'r-1', dueAt: 1, [by]: true }, priority: 2, enqueuedAt: 1, attempts: 1, state: 'running' } as WakeItem;
    const running = () => ({ item, startedAt: 1 });
    setWakeTaint(new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake: running }), running);
    const r = await find('plum');
    expect(r).toMatchObject(only);
    expect(r).not.toHaveProperty('saved');
  });
});

describe('where an item\'s words come from', () => {
  it('words from before the stamp are given with that said, and mark nobody', async () => {
    await add('plum', 'from a page');
    expect((await find('plum')).saved![0]).not.toHaveProperty('unverified');
    unstamp();
    expect((await find('plum')).saved).toMatchObject([{ title: 'plum', unverified: true }]);
    expect(conversationMarks(A.id)).toEqual(CLEAN);
  });

  it.each(['checkback', undefined] as const)('in a check-back turn, or one of no known kind (%s), they are outside: asked for, and marked on disk first', async (reasonKind) => {
    const known = await add('plum known');
    wake = { wakeId: 'w-1', attempt: 1, ...(reasonKind ? { reasonKind } : {}) };
    expect((await find('plum')).saved).toEqual([expect.objectContaining({ n: known, title: 'plum known' })]);
    unstamp();
    const r = await find('plum');
    expect(r.saved).toEqual([{ from: 'work_item', n: known, status: 'planned', at: expect.any(Number), outside: true }]);
    expect(r.note).toMatch(/outside: true/);
    expect(JSON.stringify(r)).not.toContain('plum');
    expect(conversationMarks(A.id)).toEqual(CLEAN);
    const gates = { guestSourced: () => false as const, wakeTainted: () => false, conversationTainted };
    expect(workItemTextRefusal(A.id, gates)).toBeNull();
    setConversationMarkSaver(async () => { throw new Error('disk'); });
    const refused = await find('plum', { outside: true });
    expect(refused).toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('hold text from outside') });
    expect(JSON.stringify(refused)).not.toContain('plum');
    const saved: string[] = [];
    setConversationMarkSaver(async (id) => { saved.push(id); });
    expect((await find('plum', { outside: true })).saved).toMatchObject([{ title: 'plum known', outside: true }]);
    expect([saved, conversationMarks(A.id)?.tainted]).toEqual([[A.id], true]);
    // And the item tool stores no more words from there.
    expect(workItemTextRefusal(A.id, gates)).toContain(WORK_ITEM_TEXT_REFUSAL);
  });

  it('a connected folder is noted on disk first, also where masking changes the words', async () => {
    await add('plum invoice', 'Acme owes hunter2-abcdef');
    expect(getSavedFrom(dir).saving(A.id, 'Acme owes hunter2-abcdef', ['/docs/Bills'])).toBe(true);
    setRedactedSecrets([{ name: 'SUM', value: 'hunter2-abcdef' }]);
    await add('pear');
    await find('pear');
    expect(conversationFolders(A.id)).toEqual([]);
    setConversationMarkSaver(async () => { throw new Error('disk'); });
    const refused = await find('plum');
    expect(refused).toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('connected folders') });
    expect(JSON.stringify(refused)).not.toContain('invoice');
    setConversationMarkSaver(async () => undefined);
    expect((await find('plum')).saved).toMatchObject([{ title: 'plum invoice' }]);
    expect(conversationFolders(A.id)).toEqual(['/docs/Bills']);
  });
});

it('the owner finds each item a search gives in the list of words from their folders, a closed one too', async () => {
  const from = (text: string) => expect(getSavedFrom(dir).saving(A.id, text, ['/docs/Bills'])).toBe(true);
  for (const [title, days, status] of [['plum open', 1, undefined], ['plum closed', 2, 'done'], ['plum long ago', WORK_ITEM_LIMITS.closedDays + 1, 'done']] as const) {
    from(title);
    await add(title, undefined, { days, status });
  }
  const given = (await find('plum')).saved!.map((h) => h.title);
  expect(given).toEqual(['plum open', 'plum closed']);
  expect(savedElsewhere(dir, A.id).map((x) => x.title).sort()).toEqual([...given].sort());
});

describe('what a person removed is not found', () => {
  const cancel = (n: number, status: WorkItemStatus = 'cancelled') => items.mutate(A.id, 'owner', (file, now) => ownerStatus(file, [{ n, expectedRevision: file.items.find((i) => i.n === n)!.revision }], status, now));

  it('an item the owner cancelled, until they open it again; one the bot cancelled is', async () => {
    const [mine, theirs] = [await add('plum of the bot', undefined, { status: 'cancelled' }), await add('plum of the owner')];
    expect(numbers(await find('plum')).sort()).toEqual([mine, theirs]);
    expect(await cancel(theirs)).toMatchObject({ ok: true });
    expect(numbers(await find('plum'))).toEqual([mine]);
    await cancel(theirs, 'working');
    expect(numbers(await find('plum')).sort()).toEqual([mine, theirs]);
  });

  it('one the owner cancels while the search runs', async () => {
    const n = await add('plum');
    for (let i = 0; i < 90; i += 1) writer.append({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: `message ${i}` });
    let t = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => (t += 3));
    try {
      const before = find('plum');
      expect(before).toBeInstanceOf(Promise);
      expect(numbers(await before)).toEqual([n]);
      const scan = vi.spyOn(writer, 'searchFor').mockImplementation(function* () { yield; return { hits: [], nextBefore: 0, hasMore: false }; });
      const during = find('plum');
      const file = items.read(A.id)!;
      file.items[0].cancelledByOwner = true;
      vi.spyOn(items, 'read').mockReturnValue(file);
      expect(await during).not.toHaveProperty('saved');
      scan.mockRestore();
    } finally {
      now.mockRestore();
    }
  });

  it('a bot: its items and its 1:1 go with it', async () => {
    await add('plum');
    writer.append({ workspaceId: WS, threadId: `dm:${A.id}`, kind: 'human', actor: { kind: 'human' }, title: 'plum in the 1:1' });
    expect(await find('plum')).toMatchObject({ hits: [{}], saved: [{}] });
    await forgetRemovedBot(A.id);
    expect(fs.existsSync(workItemsFile(dir, A.id)!)).toBe(false);
    expect(await find('plum')).not.toHaveProperty('saved');
    const other = await find('plum', {}, B);
    expect(other.hits).toEqual([]);
    expect(other).not.toHaveProperty('saved');
  });

  it('a group chat: nothing the owner or another bot said there', async () => {
    const thread = 'group:grp-0000cafe' as ThreadId;
    let group: object | null = { memberIds: [A.id, B.id] };
    ports.groups = { byThread: (_ws, t) => (t === thread ? group as never : null), roomGroupUntil: () => null };
    writer.append({ workspaceId: WS, threadId: thread, kind: 'human', actor: { kind: 'human' }, title: 'plum of the owner' });
    writer.append({ workspaceId: WS, threadId: thread, kind: 'status', actor: { kind: 'bot', workspaceId: WS, botId: B.id }, title: 'plum of another bot' });
    expect((await find('plum')).hits).toHaveLength(2);
    group = null;
    expect((await find('plum')).hits).toEqual([]);
  });
});
