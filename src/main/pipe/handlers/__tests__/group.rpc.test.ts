// Group chat IPC (main window only) and the one-time move of workspace rooms
// into groups: a room the owner wrote in becomes a group in General; a room
// with no owner message is no longer listed; room files are never touched.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false, on: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() }, BrowserWindow: class {} }));

vi.mock('../../../ipc/mainWindowSender', () => ({ isMainWindowSender: () => true }));

import { ipcMain } from 'electron';
import { RoomWriter } from '../../../factory/roomWriter';
import { GroupStore, getGroupStore, groupsFilePath, type GroupBotRef } from '../../../factory/groupStore';
import { BOT_GROUP_IPC } from '../../../../shared/botGroup';
import { closedThread } from '../routine.rpc';
import { createGroup, createGroupModule, listGroups, migrateRoomsToGroups, removeGroup, repairGroups, updateGroup } from '../group.rpc';
import { readsGroupChat } from '../room.rpc';
import type { ThreadId } from '../../../../shared/room';

let dir = '';
/** Stores made by a test: their queued writes land before the dir goes. */
let stores: GroupStore[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp2-group-rpc-'));
  stores = [];
});
afterEach(async () => {
  await Promise.all(stores.map((s) => s.flush().catch(() => undefined)));
  fs.rmSync(dir, { recursive: true, force: true });
});

const A = 'bot-0000000a';
const B = 'bot-0000000b';
const C = 'bot-0000000c';
const D = 'bot-0000000d';
const SOLO = 'bot-000000e0';

const BOTS: GroupBotRef[] = [
  { id: B, workspaceId: 'talked', createdAt: 2 },
  { id: A, workspaceId: 'talked', createdAt: 1 },
  { id: C, workspaceId: 'quiet', createdAt: 3 },
  { id: D, workspaceId: 'quiet', createdAt: 4 },
  { id: SOLO, workspaceId: 'solo', createdAt: 5 },
];

function rig() {
  const store = new GroupStore(groupsFilePath(dir), { bots: () => BOTS, log: () => undefined });
  store.load();
  stores.push(store);
  const writer = new RoomWriter({ dir: path.join(dir, 'factory', 'rooms'), log: () => undefined });
  return { store, writer };
}

describe('migrateRoomsToGroups', () => {
  it('a team room with an owner message becomes a group in General; a quiet room and a lone bot\'s get none; once only', () => {
    const { store, writer } = rig();
    writer.append({ workspaceId: 'talked', threadId: 'general', kind: 'human', actor: { kind: 'human' }, title: 'Hi team' });
    writer.append({ workspaceId: 'talked', threadId: 'general', kind: 'status', actor: { kind: 'bot', workspaceId: 'talked', botId: A }, title: 'Hello' });
    // The owner only ever spoke in a 1:1 here, and bots chatted in General.
    writer.append({ workspaceId: 'quiet', threadId: `dm:${C}`, kind: 'human', actor: { kind: 'human' }, title: 'Private', refs: { botId: C } });
    writer.append({ workspaceId: 'quiet', threadId: 'general', kind: 'status', actor: { kind: 'bot', workspaceId: 'quiet', botId: D }, title: 'Hi' });
    writer.append({ workspaceId: 'solo', threadId: 'general', kind: 'human', actor: { kind: 'human' }, title: 'Hi' });
    const roomFile = path.join(dir, 'factory', 'rooms', 'talked.jsonl');
    const before = fs.readFileSync(roomFile, 'utf8');

    expect(migrateRoomsToGroups(store, BOTS, writer)).toEqual(['talked']);
    expect(store.list()).toEqual([expect.objectContaining({ workspaceId: 'talked', name: '', threadId: 'general', memberIds: [A, B] })]);
    expect(store.isMigrated()).toBe(true);
    // The room's cards are where they were: the group reads General as is.
    expect(fs.readFileSync(roomFile, 'utf8')).toBe(before);
    expect(writer.read('talked').cards.map((c) => c.threadId)).toEqual(['general', 'general']);
    // Done once: a later owner message elsewhere makes nothing.
    writer.append({ workspaceId: 'quiet', threadId: 'general', kind: 'human', actor: { kind: 'human' }, title: 'Late' });
    expect(migrateRoomsToGroups(store, BOTS, writer)).toEqual([]);
    expect(store.list()).toHaveLength(1);
  });

  it('waits while the bots or the rooms cannot be read (nothing is marked done)', () => {
    const { store, writer } = rig();
    expect(migrateRoomsToGroups(store, null, writer)).toEqual([]);
    expect(migrateRoomsToGroups(store, BOTS, null)).toEqual([]);
    expect(store.isMigrated()).toBe(false);
  });
});

describe('where a routine may go on reporting', () => {
  it('a group chat in General is closed to a bot taken out of it, as any other; an ordinary General only while the list cannot tell, as for reading', () => {
    const at = (groups: unknown) => {
      fs.mkdirSync(path.join(dir, 'factory'), { recursive: true });
      fs.writeFileSync(groupsFilePath(dir), JSON.stringify({ version: 1, migrated: true, groups }));
      const { store, writer } = rig();
      const lead = { id: C, workspaceId: 'talked', template: 'coordinator', role: 'lead', enabled: true };
      const ports = { groups: store, bots: { listEnabled: () => [], get: (id: string) => (id === C ? lead : { id, workspaceId: 'talked', role: 'verifier', enabled: true }) } } as never;
      return (botId: string, thread: string) => closedThread(ports, store, { id: botId, workspaceId: 'talked' }, thread as never, writer);
    };
    const general = { id: 'grp-0000cafe', workspaceId: 'talked', name: '', memberIds: [A], threadId: 'general', createdAt: 1, updatedAt: 1 };
    const own = { ...general, id: 'grp-0000beef', threadId: 'group:grp-0000beef', name: 'Ship' };
    const live = at([general, own]);
    expect([live(A, 'general'), live(B, 'general')]).toEqual([null, 'left']);
    expect([live(A, own.threadId), live(B, own.threadId)]).toEqual([null, 'left']);
    // A Coordinator reads a live one, so it counts as in it.
    expect(live(C, 'general')).toBeNull();
    // None there, none any more, or one of another room.
    for (const groups of [[], [{ ...general, deletedAt: 5 }], [{ ...general, workspaceId: 'quiet' }]]) expect(at(groups)(B, 'general'), JSON.stringify(groups)).toBeNull();
    // The list, or the entry that may be this room's, cannot be read: closed to each bot.
    for (const groups of ['x', [{ id: 'broken', workspaceId: 'talked' }]]) for (const bot of [A, B, C]) expect(at(groups)(bot, 'general'), `${bot} ${JSON.stringify(groups)}`).toBe('unreadable');
  });
});

describe('group IPC', () => {
  it('a list says that it is damaged, and why a chat is closed', () => {
    const at = (groups: unknown, version = 1) => {
      const store = broken({ version, migrated: true, groups });
      why = (ws, thread) => store.closedWhy(ws, thread as never);
      const r = listGroups({}, { store: () => store });
      return r.ok && r.damaged === true;
    };
    let why: (ws: string, thread: string) => string | null = () => null;
    expect(at([SHARED])).toBe(false);
    expect(at([{ id: 'broken', workspaceId: 'quiet', threadId: 'group:grp-0000beef' }])).toBe(true);
    expect(why('quiet', 'group:grp-0000beef')).toBe('unreadable');
    // One missing from a list that can be read was not deleted by that.
    expect([why('quiet', 'group:grp-0000aaaa'), why('solo', 'general')]).toEqual([null, null]);
    expect(at([SHIP])).toBe(false);
    expect(why('talked', CHAT)).toBe('left');
    at([{ ...SHIP, deletedAt: 5 }]);
    expect(why('talked', CHAT)).toBe('deleted');
    // A file that cannot be read, and one a newer wmux wrote.
    for (const shut of [() => at('none'), () => at([SHIP], 2)]) {
      expect(shut()).toBe(true);
      expect(why('talked', CHAT)).toBe('unreadable');
    }
  });

  it('create, list, update and remove, refusing a malformed request', () => {
    const { store } = rig();
    const deps = { store: () => store };
    const made = createGroup({ workspaceId: 'talked', name: 'Ship', memberIds: [A, B] }, deps);
    expect(made).toMatchObject({ ok: true, group: { name: 'Ship', memberIds: [A, B] } });
    if (!made.ok) throw new Error('refused');
    expect(listGroups({ workspaceId: 'talked' }, deps)).toMatchObject({ ok: true, groups: [{ id: made.group.id }] });
    expect(listGroups({ workspaceId: 'quiet' }, deps)).toEqual({ ok: true, groups: [] });
    expect(updateGroup({ id: made.group.id, name: 'Release', memberIds: [B, A] }, deps)).toMatchObject({ ok: true, group: { name: 'Release', memberIds: [B, A] } });
    expect(createGroup({ workspaceId: 'talked', name: 'X', memberIds: 'nope' }, deps)).toMatchObject({ ok: false, code: 'invalid', field: 'members' });
    expect(updateGroup({ id: 'grp-x' }, deps)).toMatchObject({ ok: false, code: 'invalid' });
    expect(removeGroup({ id: made.group.id }, deps)).toEqual({ ok: true });
    expect(removeGroup({ id: made.group.id }, deps)).toMatchObject({ ok: false, code: 'not_found' });
    expect(listGroups({}, { store: () => null })).toMatchObject({ ok: false, code: 'not_started' });
  });
});

const CHAT = 'group:grp-0000cafe';
const SHIP = { id: 'grp-0000cafe', workspaceId: 'talked', name: 'Ship', memberIds: [A, B], threadId: CHAT, createdAt: 1, updatedAt: 1 };
const SHARED = { ...SHIP, id: 'grp-0000aaaa', name: '', threadId: 'general' };

function broken(content: unknown, bak?: unknown): GroupStore {
  const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
  fs.mkdirSync(path.join(dir, 'factory'), { recursive: true });
  fs.writeFileSync(groupsFilePath(dir), text(content));
  if (bak !== undefined) fs.writeFileSync(`${groupsFilePath(dir)}.bak`, text(bak));
  return rig().store;
}

describe('repair of a damaged list', () => {
  const HELPER = 'bot-000000cc';
  const WS = ['talked', 'quiet', 'solo'];
  /** Who reads a chat's message of a time: every bot, and a Coordinator. */
  const readers = (store: GroupStore, ws: string, thread: string, at: number) =>
    [...BOTS.map((b) => b.id), HELPER].filter((id) => readsGroupChat({ groups: store, bots: { get: (b: string) => (b === HELPER ? { id: b, role: 'lead', template: 'coordinator' } : null) } } as never, ws, thread as ThreadId, id, at));
  const shown = (store: GroupStore) => store.list().map((g) => [g.workspaceId, g.threadId === 'general' ? 'general' : 'own', g.name, g.memberIds.length]);
  const repair = (store: GroupStore, name = '') => repairGroups({ name }, { store: () => store });
  const reloaded = async (store: GroupStore) => { await store.flush(); return rig().store; };
  const kept = () => fs.readdirSync(path.join(dir, 'factory', 'corrupted')).map((f) => fs.readFileSync(path.join(dir, 'factory', 'corrupted', f), 'utf8'));

  it('puts a group without bots in the place of a damaged entry, keeps the file, and opens nothing', async () => {
    const bad = { version: 1, migrated: true, groups: [SHIP, { ...SHARED, name: 'Release', memberIds: 'x' }, { ...SHIP, id: 'grp-0000beef', threadId: 'group:grp-0000beef', workspaceId: 'quiet', name: 7 }, { ...SHIP, id: 'grp-0000dead', threadId: 'group:grp-0000dead', memberIds: 'x', deletedAt: 0 }] };
    const store = broken(bad);
    const now = Date.now();
    expect(await repair(store, 'Repaired')).toEqual({ ok: true });
    for (const s of [store, await reloaded(store)]) {
      expect(s.damaged()).toBe(false);
      expect(shown(s)).toEqual([['talked', 'own', 'Ship', 2], ['talked', 'general', 'Release', 0], ['quiet', 'own', 'Repaired', 0]]);
      // The chat that could be read is as it was; the repaired ones are read by none.
      expect(readers(s, 'talked', CHAT, now)).toEqual([B, A, HELPER]);
      expect([readers(s, 'talked', 'general', now), readers(s, 'quiet', 'group:grp-0000beef', now)]).toEqual([[], []]);
      expect(s.closedWhy('talked', 'group:grp-0000dead')).toBe('deleted');
      // What was never damaged did not close.
      expect(readers(s, 'quiet', 'general', now)).toContain(C);
    }
    expect(kept()).toEqual([JSON.stringify(bad)]);
    // The owner adds the bots as in any group chat.
    const g = store.byThread('talked', 'general')!;
    expect(updateGroup({ id: g.id, name: g.name, memberIds: [A, B] }, { store: () => store })).toMatchObject({ ok: true });
    expect(readers(store, 'talked', 'general', now)).toEqual([B, A, HELPER]);
  });

  it('an entry that may be any shared chat gives each workspace it closed one; one without its thread may be either', async () => {
    const store = broken({ version: 1, migrated: true, groups: [{ ...SHARED, deletedAt: 5 }, { id: 'broken' }, { ...SHIP, threadId: undefined, id: 'grp-0000beef', workspaceId: 'quiet', name: 'Plans' }, { ...SHIP, workspaceId: undefined, name: 'Nowhere' }] });
    const now = Date.now();
    for (const ws of ['quiet', 'solo', 'no-bots-yet']) expect(readers(store, ws, 'general', now)).toEqual([]);
    expect(await repair(store)).toEqual({ ok: true });
    for (const s of [store, await reloaded(store)]) {
      expect(shown(s)).toEqual([['quiet', 'general', 'Plans', 0], ['quiet', 'own', 'Plans', 0], ['solo', 'general', 'Shared chat (repaired)', 0]]);
      for (const ws of ['quiet', 'solo']) expect(readers(s, ws, 'general', now)).toEqual([]);
      // No bot was there to name it: what was said up to the repair stays closed.
      expect(readers(s, 'no-bots-yet', 'general', now)).toEqual([]);
      expect(readers(s, 'no-bots-yet', 'general', Date.now() + 60_000)).toContain(A);
      // Deleted before the damage, and still so.
      expect(s.byThread('talked', 'general')).toBeNull();
    }
    // A workspace with one bot: its shared chat can have that one.
    const solo = store.byThread('solo', 'general')!;
    expect(updateGroup({ id: solo.id, memberIds: [] }, { store: () => store })).toMatchObject({ ok: false, field: 'members' });
    expect(updateGroup({ id: solo.id, memberIds: [SOLO] }, { store: () => store })).toMatchObject({ ok: true });
  });

  it('a file that cannot be read at all comes back from its backup without any bot, else as one empty shared chat per workspace', async () => {
    const bad = { version: 1, groups: {} };
    const good = { version: 1, migrated: true, groups: [SHIP, SHARED, { ...SHARED, id: 'grp-0000dead', workspaceId: 'quiet', deletedAt: 5 }] };
    const now = Date.now();
    const store = broken(bad, good);
    expect([store.damaged(), store.list()]).toEqual([true, []]);
    expect(await repair(store)).toEqual({ ok: true });
    for (const s of [store, await reloaded(store)]) {
      expect(shown(s)).toEqual([['talked', 'own', 'Ship', 0], ['talked', 'general', '', 0]]);
      for (const t of ['general', CHAT]) expect(readers(s, 'talked', t, now)).toEqual([]);
      expect([readers(s, 'quiet', 'general', 5), s.closedWhy('quiet', 'general')]).toEqual([[], 'deleted']);
      // The backup says that it never was a group chat.
      expect(readers(s, 'solo', 'general', now)).toContain(SOLO);
    }
    expect(kept().sort()).toEqual([JSON.stringify(bad), JSON.stringify(good)].sort());
    for (const backup of [undefined, '{"version":1,', { version: 1, groups: [SHIP] }]) {
      fs.rmSync(path.join(dir, 'factory'), { recursive: true, force: true });
      const none = broken(bad, backup);
      expect(await repair(none)).toEqual({ ok: true });
      for (const s of [none, await reloaded(none)]) {
        expect(shown(s).filter((g) => g[1] === 'general')).toEqual(['talked', 'quiet', 'solo'].map((ws) => [ws, 'general', 'Shared chat (repaired)', 0]));
        for (const ws of [...WS, 'no-bots-yet']) expect(readers(s, ws, 'general', now)).toEqual([]);
        // No start of wmux makes a room a group chat by itself again.
        expect(s.isMigrated()).toBe(true);
      }
    }
  });

  it('changes nothing for a list a newer wmux wrote, before the bots are loaded, or when the file cannot be kept; one mended by hand counts after a restart only', async () => {
    const newer = broken({ version: 2, groups: [] });
    expect(await repair(newer)).toMatchObject({ ok: false, message: expect.stringContaining('newer version of wmux') });
    const store = broken({ version: 1, groups: {} });
    const early = new GroupStore(groupsFilePath(dir), { bots: () => null, log: () => undefined });
    early.load();
    expect(await repair(early)).toMatchObject({ ok: false, code: 'not_started' });
    fs.writeFileSync(path.join(dir, 'factory', 'corrupted'), '');
    expect(await repair(store)).toMatchObject({ ok: false, code: 'error', message: expect.stringContaining('nothing was changed') });
    expect([newer, early, store].map((s) => s.damaged())).toEqual([true, true, true]);
    fs.rmSync(path.join(dir, 'factory'), { recursive: true, force: true });
    const mended = JSON.stringify({ version: 1, migrated: true, groups: [SHIP] });
    for (const damage of [{ version: 1, groups: {} }, { version: 1, migrated: true, groups: [{ ...SHIP, memberIds: 'x' }] }]) {
      const part = broken(damage);
      fs.writeFileSync(groupsFilePath(dir), mended);
      expect(await repair(part)).toEqual({ ok: true });
      expect(shown(part)).toEqual([['talked', 'own', 'Ship', 0]]);
      expect(kept()).toEqual([mended]);
      await part.flush();
      fs.rmSync(path.join(dir, 'factory'), { recursive: true, force: true });
      // A restart instead of the button.
      broken(damage);
      fs.writeFileSync(groupsFilePath(dir), mended);
      expect(shown(rig().store)).toEqual([['talked', 'own', 'Ship', 2]]);
      fs.rmSync(path.join(dir, 'factory'), { recursive: true, force: true });
    }
    expect(await repairGroups({}, { store: () => null })).toMatchObject({ ok: false, code: 'not_started' });
  });

  it('goes by the backup where the file is cut short or gone: keeps both, refuses a newer one, and what an earlier repair closed stays so', async () => {
    const at = groupsFilePath(dir);
    const newer = broken('{"version":2,', { version: 2, groups: [] });
    expect(await repair(newer)).toMatchObject({ ok: false, message: expect.stringContaining('newer version of wmux') });
    fs.rmSync(path.join(dir, 'factory'), { recursive: true, force: true });
    // The list was read from the backup, one entry of it damaged.
    const bak = { version: 1, migrated: true, groups: [{ ...SHIP, name: 7 }] };
    const cut = broken('{"version":1,', bak);
    expect(await repair(cut)).toEqual({ ok: true });
    expect(kept().sort()).toEqual(['{"version":1,', JSON.stringify(bak)].sort());
    await cut.flush();
    fs.rmSync(path.join(dir, 'factory'), { recursive: true, force: true });
    broken('', bak);
    fs.rmSync(at);
    const gone = rig().store;
    expect(gone.damaged()).toBe(true);
    expect(await repair(gone, 'Repaired')).toEqual({ ok: true });
    expect(shown(await reloaded(gone))).toEqual([['talked', 'own', 'Repaired', 0]]);
    fs.rmSync(path.join(dir, 'factory'), { recursive: true, force: true });
    const again = broken({ version: 1, groups: {} }, { version: 1, migrated: true, groups: [], sharedClosedUntil: 50 });
    expect(await repair(again)).toEqual({ ok: true });
    for (const s of [again, await reloaded(again)]) expect([readers(s, 'no-bots-yet', 'general', 50), readers(s, 'no-bots-yet', 'general', 51).length]).toEqual([[], 6]);
  });

  it('a shared chat that was deleted and then damaged opens nothing said up to the repair', async () => {
    for (const deletedAt of [0, 5]) {
      const store = broken({ version: 1, migrated: true, groups: [{ ...SHARED, memberIds: 'x', deletedAt }] });
      const now = Date.now();
      expect(await repair(store)).toEqual({ ok: true });
      for (const s of [store, await reloaded(store)]) {
        expect([s.list(), s.closedWhy('talked', 'general')]).toEqual([[], 'deleted']);
        for (const at of [deletedAt + 1, now - 1]) expect(readers(s, 'talked', 'general', at), `${deletedAt} ${at}`).toEqual([]);
        // From then on it is the room's, as after any deleted one.
        expect(readers(s, 'talked', 'general', Date.now() + 60_000)).toContain(A);
      }
      fs.rmSync(path.join(dir, 'factory'), { recursive: true, force: true });
    }
  });

  it('a chat whose deletion cannot be read does not come back as a live one', async () => {
    const store = broken({ version: 1, migrated: true, groups: [{ ...SHIP, deletedAt: 'yesterday' }, { ...SHARED, deletedAt: null }] });
    expect([store.damaged(), store.list()]).toEqual([true, []]);
    for (const t of ['general', CHAT]) expect(readers(store, 'talked', t, Date.now())).toEqual([]);
    expect(await repair(store)).toEqual({ ok: true });
    for (const t of ['general', CHAT]) expect(readers(store, 'talked', t, Date.now())).toEqual([]);
  });

  it('a chat whose bots were all deleted is still read by a Coordinator, one that was repaired is not; a repaired chat of its own can have one bot', async () => {
    const store = broken({ version: 1, migrated: true, groups: [{ ...SHIP, memberIds: ['bot-0000dead'] }, { ...SHIP, id: 'grp-0000beef', threadId: 'group:grp-0000beef', workspaceId: 'solo', memberIds: 'x' }] });
    expect(await repair(store)).toEqual({ ok: true });
    for (const s of [store, await reloaded(store)]) {
      expect(shown(s)).toEqual([['talked', 'own', 'Ship', 0], ['solo', 'own', 'Ship', 0]]);
      expect([readers(s, 'talked', CHAT, 1), readers(s, 'solo', 'group:grp-0000beef', 1)]).toEqual([[HELPER], []]);
    }
    expect(updateGroup({ id: 'grp-0000beef', name: 'Ship', memberIds: [SOLO] }, { store: () => store })).toMatchObject({ ok: true });
    expect(readers(store, 'solo', 'group:grp-0000beef', 1)).toEqual([SOLO, HELPER]);
  });

  it('waits for a save that is running: what it copies aside is the list as it was last saved', async () => {
    const store = broken({ version: 1, migrated: true, groups: [SHIP, { ...SHARED, memberIds: 'x' }] });
    expect(updateGroup({ id: SHIP.id, name: 'Renamed just now', memberIds: [A, B] }, { store: () => store })).toMatchObject({ ok: true });
    expect(await repair(store)).toEqual({ ok: true });
    const files = kept().map((text) => JSON.parse(text) as { groups: Array<Record<string, unknown>> });
    expect(files.some((f) => f.groups.some((g) => g.name === 'Renamed just now') && f.groups.some((g) => g.memberIds === 'x'))).toBe(true);
    expect(shown(await reloaded(store))).toEqual([['talked', 'own', 'Renamed just now', 2], ['talked', 'general', '', 0]]);
  });

  it('a file broken or removed by hand before the repair does not bring back an older list, nor open anything', async () => {
    const older = { version: 1, migrated: true, groups: [{ ...SHIP, memberIds: [A, B, C] }] };
    for (const now of ['{"version":1,', null]) {
      const store = broken({ version: 1, migrated: true, groups: [SHIP, { ...SHARED, memberIds: 'x' }] }, older);
      if (now === null) { fs.rmSync(groupsFilePath(dir)); fs.rmSync(`${groupsFilePath(dir)}.bak`); } else fs.writeFileSync(groupsFilePath(dir), now);
      expect(await repair(store)).toEqual({ ok: true });
      for (const s of [store, await reloaded(store)]) {
        expect(s.byThread('talked', CHAT)?.memberIds, String(now)).toEqual([A, B]);
        expect(readers(s, 'talked', 'general', Date.now())).toEqual([]);
      }
      fs.rmSync(path.join(dir, 'factory'), { recursive: true, force: true });
    }
    // The whole list could not be read, and is gone now.
    const gone = broken({ version: 1, groups: {} });
    fs.rmSync(groupsFilePath(dir));
    expect(await repair(gone)).toEqual({ ok: true });
    for (const ws of WS) expect(readers(gone, ws, 'general', Date.now()), ws).toEqual([]);
  });

  it('a list whose version alone is damaged tells of its chats itself, before its backup does', async () => {
    const store = broken({ migrated: true, groups: [{ ...SHIP, name: 'Ship now' }, { ...SHIP, id: 'grp-0000beef', threadId: 'group:grp-0000beef', name: 'New' }] }, { version: 1, migrated: true, groups: [SHIP, SHARED] });
    expect(await repair(store)).toEqual({ ok: true });
    expect(shown(store)).toEqual([['talked', 'own', 'Ship now', 0], ['talked', 'own', 'New', 0], ['talked', 'general', '', 0]]);
  });

  it('changes nothing when the backup the list was read from cannot be copied aside', async () => {
    const bak = `${groupsFilePath(dir)}.bak`;
    const text = JSON.stringify({ version: 1, migrated: true, groups: [{ ...SHIP, name: 7 }] });
    broken('', text);
    fs.rmSync(groupsFilePath(dir));
    const store = rig().store;
    fs.writeFileSync(path.join(dir, 'factory', 'corrupted'), '');
    expect(await repair(store)).toMatchObject({ ok: false, code: 'error', message: expect.stringMatching(/groups\.json\.bak could not be copied aside, so nothing was changed/) });
    expect([store.damaged(), store.list(), fs.readFileSync(bak, 'utf8')]).toEqual([true, [], text]);
  });
});

describe('group IPC at boot (before the factory starts)', () => {
  type Handler = (e: unknown, req: unknown) => Promise<unknown>;
  const handlerFor = (channel: string): Handler => {
    const calls = vi.mocked(ipcMain.handle).mock.calls.filter((c) => c[0] === channel);
    return calls[calls.length - 1][1] as unknown as Handler;
  };

  it('is registered with the module; a list waits for the store and answers once it starts, a change refuses until then', async () => {
    vi.mocked(ipcMain.handle).mockClear();
    const send = vi.fn();
    const win = { isDestroyed: () => false, webContents: { send } };
    const mod = createGroupModule({ wmuxDir: () => dir, getMainWindow: () => win as never }, { waitMs: 5_000 });
    try {
      expect(vi.mocked(ipcMain.handle).mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(Object.values(BOT_GROUP_IPC)));
      expect(getGroupStore()).toBeNull();
      const listed = handlerFor(BOT_GROUP_IPC.list)({}, {});
      expect(await handlerFor(BOT_GROUP_IPC.create)({}, { workspaceId: 'w', name: 'n', memberIds: [] })).toMatchObject({ ok: false, code: 'not_started' });
      await mod.start?.();
      expect(await listed).toEqual({ ok: true, groups: [] });
      // A list that gave up waiting is told to read again.
      expect(send).toHaveBeenCalledWith(expect.any(String), { type: 'groups-changed' });
    } finally {
      await getGroupStore()?.flush().catch(() => undefined);
      await mod.dispose?.();
    }
  });

  it('a list that waited too long answers not_started', async () => {
    vi.mocked(ipcMain.handle).mockClear();
    const mod = createGroupModule({ wmuxDir: () => dir, getMainWindow: () => null }, { waitMs: 20 });
    try {
      expect(await handlerFor(BOT_GROUP_IPC.list)({}, {})).toMatchObject({ ok: false, code: 'not_started' });
    } finally {
      await mod.dispose?.();
    }
  });
});
