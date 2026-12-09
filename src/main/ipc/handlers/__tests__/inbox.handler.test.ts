// The owner's inbox over IPC: main window only, marks applied (archived news
// hidden, a to-do never archived), marks of items gone pruned, the file kept
// across a restart, and the factory module registering no pipe method.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotProfile } from '../../../../shared/bot';
import type { WorkItem } from '../../../../shared/botWorkItem';
import type { RoomCard } from '../../../../shared/room';
import type { FactoryRpcModule } from '../../../factory/factoryHost';
import { persisterWritesSettled } from '../../../factory/versionedFile';
import { InboxMarkStore, getInboxMarks } from '../../../factory/inboxMarks';
import { createInboxHandlers } from '../inbox.handler';

const sender = vi.hoisted(() => ({ main: true }));
vi.mock('../../mainWindowSender', () => ({ isMainWindowSender: () => sender.main }));
const registered = vi.hoisted((): Array<{ name: string; register: FactoryRpcModule }> => []);
vi.mock('../../../factory/factoryHost', () => ({
  registerFactoryRpcModule: (name: string, register: FactoryRpcModule) => { registered.push({ name, register }); },
}));


const NOW = 2_000_000_000;
const e = {};

describe('inbox handlers', () => {
  let dir = '';
  let store: InboxMarkStore;
  let cards: RoomCard[] = [];
  let factoryOn = true;
  let writerUp = true;
  let bots = ['bot-a'];
  let workItems: WorkItem[] | null = [];
  let now = NOW;
  const question = { version: 1, id: 'c-q', seq: 1, workspaceId: 'ws-1', threadId: 'general', kind: 'question', state: 'open', at: NOW - 100, actor: { kind: 'bot', workspaceId: 'ws-1', botId: 'bot-a' }, title: 'Which branch?' } as RoomCard;
  const notStarted = { version: 1, id: 'c-r', seq: 2, workspaceId: 'ws-1', threadId: 'general', kind: 'routine', at: NOW - 50, actor: { kind: 'system' }, title: "Couldn't start: nightly", refs: { routineId: 'r-abcdefgh', botId: 'bot-a' } } as RoomCard;
  const make = () => createInboxHandlers(() => null, {
    marks: () => store,
    sources: {
      factoryOn: () => factoryOn,
      bots: () => bots.map((id) => ({ id, workspaceId: 'ws-1' }) as unknown as BotProfile),
      cards: (_ws, match) => (writerUp ? { cards: cards.filter(match), whole: true } : null),
      suggestions: () => [],
      workItems: (botId) => (botId === 'bot-a' ? workItems : []),
      now: () => now,
    },
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-h-'));
    store = new InboxMarkStore({ file: path.join(dir, 'inbox-marks.json') });
    cards = [question, notStarted];
    factoryOn = true;
    writerUp = true;
    bots = ['bot-a'];
    workItems = [];
    now = NOW;
    sender.main = true;
  });
  afterEach(async () => {
    await persisterWritesSettled();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('answers the main window only', async () => {
    sender.main = false;
    const h = make();
    expect(await h.list(e)).toMatchObject({ ok: false, code: 'refused' });
    expect(await h.mark(e, { patches: [{ key: 'routine:ws-1:c-r', op: 'read' }] })).toMatchObject({ ok: false, code: 'refused' });
  });

  it('lists to-dos and news, reads and archives news, never a to-do', async () => {
    const h = make();
    const first = await h.list(e);
    expect(first.ok && first.items.map((i) => [i.key, i.todo, i.read])).toEqual([['card:ws-1:c-q', true, false], ['routine:ws-1:c-r', false, false]]);
    const marked = await h.mark(e, { patches: [{ key: 'routine:ws-1:c-r', op: 'read' }, { key: 'card:ws-1:c-q', op: 'archive' }, { key: 'card:ws-1:c-gone', op: 'read' }] });
    expect(marked).toEqual({ ok: true, results: [{ key: 'routine:ws-1:c-r', ok: true }, { key: 'card:ws-1:c-q', ok: false, code: 'todo' }, { key: 'card:ws-1:c-gone', ok: false, code: 'not_found' }] });
    const read = await h.list(e);
    expect(read.ok && read.items.find((i) => i.kind === 'routine')?.read).toBe(true);
    await h.mark(e, { patches: [{ key: 'routine:ws-1:c-r', op: 'archive' }] });
    const archived = await h.list(e);
    expect(archived.ok && archived.items.map((i) => i.key)).toEqual(['card:ws-1:c-q']);
  });

  it('keeps every mark while Bots is off or the room writer is not running', async () => {
    const h = make();
    await h.mark(e, { patches: [{ key: 'routine:ws-1:c-r', op: 'read' }] });
    factoryOn = false;
    expect(await h.list(e)).toMatchObject({ ok: true, items: [] });
    factoryOn = true;
    writerUp = false;
    await h.list(e);
    expect(Object.keys(store.all())).toEqual(['routine:ws-1:c-r']);
  });

  it('lists without marks and refuses to mark when the marks file cannot be read', async () => {
    const file = path.join(dir, 'inbox-marks.json');
    fs.writeFileSync(file, JSON.stringify({ version: 99, marks: {} }));
    store = new InboxMarkStore({ file });
    expect(() => store.load()).toThrow();
    expect(store.readOnly).toBe(true);
    const h = make();
    const listed = await h.list(e);
    expect(listed.ok && listed.items).toHaveLength(2);
    expect(await h.mark(e, { patches: [{ key: 'routine:ws-1:c-r', op: 'read' }] })).toMatchObject({ ok: false, code: 'unavailable' });
    await persisterWritesSettled();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(99);
  });

  it('treats a marks file whose marks are not a map as unreadable', () => {
    for (const marks of [[], null, 'x']) {
      const file = path.join(dir, 'inbox-marks.json');
      fs.writeFileSync(file, JSON.stringify({ version: 1, marks }));
      const s = new InboxMarkStore({ file });
      expect(() => s.load()).toThrow();
      expect(s.readOnly).toBe(true);
    }
  });

  it('refuses a malformed call', async () => {
    expect(await make().mark(e, { patches: [{ key: 'notes:x', op: 'read' }] })).toMatchObject({ ok: false, code: 'invalid_argument' });
  });

  it('prunes the marks of items gone, keeps A2A marks, and keeps marks across a restart', async () => {
    const h = make();
    await h.mark(e, { patches: [{ key: 'card:ws-1:c-q', op: 'snooze', until: NOW + 60_000 }, { key: 'a2a:task-1', op: 'snooze', sig: 'input-required:1' }] });
    const listed = await h.list(e);
    expect(listed.ok && listed.items[0]).toMatchObject({ snoozed: true, snoozeUntil: NOW + 60_000 });
    expect(listed.ok && listed.marks).toEqual({ 'a2a:task-1': { at: NOW, snoozeSig: 'input-required:1' } });
    cards = [notStarted];
    await h.list(e);
    expect(Object.keys(store.all())).toEqual(['a2a:task-1']);
    await store.flush();
    const again = new InboxMarkStore({ file: path.join(dir, 'inbox-marks.json') });
    again.load();
    expect(again.all()).toEqual({ 'a2a:task-1': { at: NOW, snoozeSig: 'input-required:1' } });
  });

  describe('work items', () => {
    const item = (over: Partial<WorkItem>): WorkItem => ({
      n: 1, title: 'Rewrite the build', status: 'waiting', waitingOn: 'CI', revision: 4, links: [], createdAt: NOW - 1000, updatedAt: NOW - 500, events: [], ...over,
    });

    it('snoozes a waiting item until it changes, and wakes it when its status or revision moves', async () => {
      workItems = [item({})];
      const h = make();
      expect(await h.mark(e, { patches: [{ key: 'item:bot-a:1', op: 'snooze' }] })).toEqual({ ok: true, results: [{ key: 'item:bot-a:1', ok: true }] });
      expect(store.all()['item:bot-a:1']).toMatchObject({ snoozeSig: 'waiting:4' });
      const snoozed = await h.list(e);
      expect(snoozed.ok && snoozed.items.find((i) => i.key === 'item:bot-a:1')?.snoozed).toBe(true);
      workItems = [item({ revision: 5, updatedAt: NOW - 100 })];
      const woke = await h.list(e);
      expect(woke.ok && woke.items.find((i) => i.key === 'item:bot-a:1')).toMatchObject({ snoozed: false, read: false });
    });

    it('reads and archives an item as news', async () => {
      workItems = [item({})];
      const h = make();
      await h.mark(e, { patches: [{ key: 'item:bot-a:1', op: 'archive' }] });
      const listed = await h.list(e);
      expect(listed.ok && listed.items.map((i) => i.key)).not.toContain('item:bot-a:1');
    });

    it('reads a read waiting item as new once it goes stale, keeping a snooze until it changes', async () => {
      workItems = [item({ n: 1 }), item({ n: 2 })];
      const h = make();
      await h.mark(e, { patches: [{ key: 'item:bot-a:1', op: 'read' }, { key: 'item:bot-a:2', op: 'snooze' }] });
      const before = await h.list(e);
      expect(before.ok && before.items.filter((i) => i.kind === 'item').map((i) => [i.read, i.snoozed])).toEqual([[true, false], [false, true]]);
      now = NOW + 6 * 86_400_000;
      const after = await h.list(e);
      expect(after.ok && after.items.filter((i) => i.kind === 'item').map((i) => [i.read, i.snoozed])).toEqual([[false, false], [false, true]]);
    });

    it('keeps an archived stale item gone past the mark TTL until it changes', async () => {
      const DAY = 86_400_000;
      workItems = [item({ n: 1, status: 'working', updatedAt: NOW - 6 * DAY })];
      const h = make();
      expect(await h.mark(e, { patches: [{ key: 'item:bot-a:1', op: 'archive' }] })).toMatchObject({ ok: true, results: [{ ok: true }] });
      const keys = async () => { const r = await h.list(e); return r.ok ? r.items.filter((i) => i.kind === 'item').map((i) => i.key) : null; };
      expect(await keys()).toEqual([]);
      now = NOW + 31 * DAY;
      expect(await keys()).toEqual([]);
      expect(store.all()).toEqual({});
      // The bot moves it on: a new time and signature, so it is news again.
      workItems = [item({ n: 1, status: 'waiting', revision: 5, updatedAt: now - 10 })];
      expect(await keys()).toEqual(['item:bot-a:1']);
      const back = await h.list(e);
      expect(back.ok && back.items.find((i) => i.key === 'item:bot-a:1')?.read).toBe(false);
    });

    it('refuses the key of an item that is not listed: waiting on the owner, moving, closed or unknown', async () => {
      workItems = [item({ n: 1, status: 'needs_you', links: [{ kind: 'ask', id: 'h-1' }] }), item({ n: 2, status: 'working' }), item({ n: 3, status: 'done', closedAt: NOW - 10 })];
      const keys = ['item:bot-a:1', 'item:bot-a:2', 'item:bot-a:3', 'item:bot-a:9', 'item:bot-z:1'];
      const marked = await make().mark(e, { patches: keys.map((key) => ({ key, op: 'snooze' })) });
      expect(marked).toEqual({ ok: true, results: keys.map((key) => ({ key, ok: false, code: 'not_found' })) });
      expect(store.all()).toEqual({});
    });

    it('prunes an item\'s mark once it leaves or its bot is removed, but not while the items cannot be read', async () => {
      workItems = [item({ n: 1 }), item({ n: 2 })];
      const h = make();
      await h.mark(e, { patches: [{ key: 'item:bot-a:1', op: 'read' }, { key: 'item:bot-a:2', op: 'snooze', until: NOW + 60_000 }] });
      workItems = null;
      await h.list(e);
      expect(Object.keys(store.all()).sort()).toEqual(['item:bot-a:1', 'item:bot-a:2']);
      workItems = [item({ n: 2 })];
      await h.list(e);
      expect(Object.keys(store.all())).toEqual(['item:bot-a:2']);
      bots = [];
      await h.list(e);
      expect(store.all()).toEqual({});
    });
  });

  it('registers a factory module with no pipe method, which starts the store', async () => {
    const mod = registered.find((m) => m.name === 'inbox');
    expect(mod).toBeDefined();
    const calls: string[] = [];
    const router = new Proxy({}, { get: (_t, prop) => (...args: unknown[]) => { calls.push(`${String(prop)}:${String(args[0])}`); } });
    if (!mod) throw new Error('no inbox module');
    const life = mod.register(router as never, { wmuxDir: () => dir } as never) as { start(): void; dispose(): Promise<void> };
    expect(calls).toEqual([]);
    life.start();
    expect(getInboxMarks()).not.toBeNull();
    await life.dispose();
    expect(getInboxMarks()).toBeNull();
  });
});
