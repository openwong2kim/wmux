// The owner's inbox over IPC: main window only, marks applied (archived news
// hidden, a to-do never archived), marks of items gone pruned, the file kept
// across a restart, and the factory module registering no pipe method.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotProfile } from '../../../../shared/bot';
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
  const question = { version: 1, id: 'c-q', seq: 1, workspaceId: 'ws-1', threadId: 'general', kind: 'question', state: 'open', at: NOW - 100, actor: { kind: 'bot', workspaceId: 'ws-1', botId: 'bot-a' }, title: 'Which branch?' } as RoomCard;
  const notStarted = { version: 1, id: 'c-r', seq: 2, workspaceId: 'ws-1', threadId: 'general', kind: 'routine', at: NOW - 50, actor: { kind: 'system' }, title: "Couldn't start: nightly", refs: { routineId: 'r-abcdefgh', botId: 'bot-a' } } as RoomCard;
  const make = () => createInboxHandlers(() => null, {
    marks: () => store,
    sources: {
      factoryOn: () => factoryOn,
      bots: () => [{ id: 'bot-a', workspaceId: 'ws-1' } as unknown as BotProfile],
      cards: (_ws, match) => (writerUp ? { cards: cards.filter(match), whole: true } : null),
      suggestions: () => [],
      now: () => NOW,
    },
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-h-'));
    store = new InboxMarkStore({ file: path.join(dir, 'inbox-marks.json') });
    cards = [question, notStarted];
    factoryOn = true;
    writerUp = true;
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
    expect(listed.ok && listed.items[0].snoozed).toBe(true);
    expect(listed.ok && listed.marks).toEqual({ 'a2a:task-1': { at: NOW, snoozeSig: 'input-required:1' } });
    cards = [notStarted];
    await h.list(e);
    expect(Object.keys(store.all())).toEqual(['a2a:task-1']);
    await store.flush();
    const again = new InboxMarkStore({ file: path.join(dir, 'inbox-marks.json') });
    again.load();
    expect(again.all()).toEqual({ 'a2a:task-1': { at: NOW, snoozeSig: 'input-required:1' } });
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
