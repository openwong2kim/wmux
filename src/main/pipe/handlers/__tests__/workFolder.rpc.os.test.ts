// @wmux-lane integration
// It moves real files in a real folder.
// folder.move: only a bot, only in its own folder, not where its file tools
// are off or in a turn without a folder, and one call at a time.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/repo', getPath: () => '/home' }, shell: { trashItem: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

import type { RpcContext } from '../../../../shared/rpc';
import type { WakeItem, WakeReason } from '../../../../shared/wake';
import { __resetBotFileRecordsForTesting, getBotFileRecords } from '../../../factory/botFileRecords';
import { __resetConversationMarksForTesting, startConversation } from '../../../factory/conversationMarks';
import { RoomWriter, setRoutineRunProbe } from '../../../factory/roomWriter';
import { __resetRedactedSecretsForTesting, setRedactedSecrets } from '../../../factory/secretRedaction';
import { WakeTaint, setWakeTaint } from '../../../factory/wakeTaint';
import type { BrowserWindow } from 'electron';
import type { BotProfile } from '../../../../shared/bot';
import { handleFolderMove, workFolderIpcHandlers, type FolderHandlerDeps } from '../workFolder.rpc';
import { TrashRefused } from '../../../systemTrash';

const BOT = 'bot-0000000a';
const asBot: RpcContext = { origin: 'local', bot: { workspaceId: 'ws', botId: BOT, role: 'lead' } };
let dir: string;
let work: string;
let running: WakeItem | null;
let deps: FolderHandlerDeps;
const wake = (reason: WakeReason): WakeItem => ({ id: 'w', botId: BOT, workspaceId: 'ws', reason, priority: 0, enqueuedAt: 1, attempts: 1, state: 'running' });

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wp2-folder-rpc-')));
  work = path.join(dir, 'bots', 'Desk');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'a.md'), 'x');
  running = wake({ kind: 'human', text: 'hi', source: 'desktop' });
  const runningWake = () => (running ? { item: running, startedAt: 1 } : null);
  setWakeTaint(new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake }), runningWake);
  startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
  deps = { wmuxDir: () => dir, folder: () => ({ ok: true, path: work }), trash: async (p) => fs.rmSync(p), enabled: () => true };
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  setWakeTaint(null);
  __resetConversationMarksForTesting();
  __resetBotFileRecordsForTesting();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('folder.move', () => {
  const req = { moves: [{ from: 'a.md', to: 'b.md' }] };

  it('moves for a bot in a turn of the owner\'s, one call after the other', async () => {
    const [one, two] = await Promise.all([handleFolderMove(req, asBot, deps), handleFolderMove({ moves: [{ from: 'b.md', to: 'c.md' }] }, asBot, deps)]);
    expect([one.ok, two.ok]).toEqual([true, true]);
    expect(fs.readdirSync(work)).toEqual(['c.md']);
  });

  it('says why a file larger than the Recycle Bin takes stays', async () => {
    expect(await handleFolderMove({ trash: ['a.md'] }, asBot, { ...deps, trash: async () => { throw new TrashRefused('too-large'); } })).toMatchObject({ ok: false, code: 'stopped', message: expect.stringContaining('larger than the Recycle Bin') });
    expect(fs.readdirSync(work)).toEqual(['a.md']);
  });

  it('refuses anybody else, a bot switched off, a look around, a guest, and without a folder', async () => {
    const folder = vi.fn(deps.folder);
    for (const ctx of [undefined, { origin: 'local', operator: true } as RpcContext]) expect(await handleFolderMove(req, ctx, { ...deps, folder })).toMatchObject({ code: 'not_authorized' });
    expect(await handleFolderMove(req, asBot, { ...deps, folder, enabled: () => false })).toMatchObject({ code: 'not_authorized' });
    for (const reason of [{ kind: 'look', slot: 1 }, { kind: 'guest', guestId: 'g', guestName: 'G', cardId: 'c', text: 't' }] as WakeReason[]) {
      running = wake(reason);
      expect(await handleFolderMove(req, asBot, { ...deps, folder }), reason.kind).toMatchObject({ code: 'not_authorized' });
    }
    // No folder was made for any of them.
    expect(folder).not.toHaveBeenCalled();
    running = wake({ kind: 'human', text: 'hi', source: 'desktop' });
    expect(await handleFolderMove(req, asBot, { ...deps, folder: () => ({ ok: false, reason: 'no' }) })).toMatchObject({ code: 'not_started' });
    expect(fs.readdirSync(work)).toEqual(['a.md']);
  });

  it('a call that waited runs only for the wake that asked, never with a later wake\'s rights', async () => {
    let release = (): void => undefined;
    const trash = vi.fn((p: string) => new Promise<void>((done) => { release = () => { fs.rmSync(p); done(); }; }));
    fs.writeFileSync(path.join(work, 'first.md'), 'x');
    const first = handleFolderMove({ trash: ['first.md'] }, asBot, { ...deps, trash });
    await vi.waitFor(() => expect(trash).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    // A routine asks for the owner's file behind it; then the owner's turn begins.
    running = { ...wake({ kind: 'routine', routineId: 'r' } as unknown as WakeReason), id: 'routine' };
    const second = handleFolderMove({ trash: ['a.md'] }, asBot, { ...deps, trash });
    running = { ...wake({ kind: 'human', text: 'hi', source: 'desktop' }), id: 'later' };
    release();
    expect(await first).toMatchObject({ trashed: ['first.md'] });
    expect(await second).toMatchObject({ ok: false, message: 'this turn is over' });
    expect(trash).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(work)).toEqual(['a.md']);
  });

  it('the owner\'s switch stops it between two items', async () => {
    let on = true;
    fs.writeFileSync(path.join(work, 'b.md'), 'x');
    const trash = vi.fn(async (p: string) => { fs.rmSync(p); on = false; });
    expect(await handleFolderMove({ trash: ['a.md', 'b.md'] }, asBot, { ...deps, trash, enabled: () => on })).toMatchObject({ ok: false, code: 'stopped', trashed: ['a.md'] });
    expect(fs.readdirSync(work)).toEqual(['b.md']);
  });
});

describe('the owner\'s side', () => {
  const frame = {};
  const webContents = { id: 7, mainFrame: frame };
  const win = { isDestroyed: () => false, webContents } as unknown as BrowserWindow;
  const owner = { sender: webContents, senderFrame: frame } as never;
  const open = vi.fn(async () => '');
  const dropped = vi.fn((token: unknown, sender: number): { paths: string[]; more: number } | null => ((token === 'tok' || token === 'many') && sender === 7 ? { paths: [path.join(dir, 'from.pdf')], more: token === 'many' ? 7 : 0 } : null));
  const make = (engine = 'claude-sdk') => workFolderIpcHandlers(() => win, {
    wmuxDir: () => dir, bot: (id) => (id === BOT ? { id: BOT, engine: { kind: engine }, folder: { path: work } } as unknown as BotProfile : null),
    folder: () => ({ ok: true, path: work }), open, dropped, held: () => [], pick: async () => null,
  });

  it('answers the main window only, for a bot there is, and names the folder itself', async () => {
    const h = make();
    for (const run of Object.values(h)) for (const e of [{ sender: {}, senderFrame: frame }, { sender: webContents, senderFrame: {} }]) expect((await run(e as never, { botId: BOT, token: 'tok', id: 'x' })).ok).toBe(false);
    expect(open).not.toHaveBeenCalled();
    for (const botId of [undefined, 'bot-0000000b', '../x']) expect((await h.open(owner, { botId })).ok).toBe(false);
    expect(await h.open(owner, { botId: BOT, path: '/etc' })).toEqual({ ok: true });
    expect(open.mock.calls).toEqual([[work]]);
    expect(await make('hermes').read(owner, { botId: BOT })).toMatchObject({ ok: true, available: false });
    expect((await make('hermes').open(owner, { botId: BOT })).ok).toBe(false);
  });

  it('lists the files of the bot named, and shows one it made in Finder, no other', async () => {
    const reveal = vi.fn();
    const ownerCards = vi.fn((_ws: string, match: (c: never) => boolean) => ({ cards: [
      { id: 'c1', workspaceId: 'ws', threadId: 'general', at: 5, actor: { kind: 'bot', botId: BOT }, files: [{ id: 'f', name: 'report.md', mediaType: 'text/markdown', bytes: 3 }] },
      { id: 'c2', workspaceId: 'ws', threadId: 'general', at: 6, actor: { kind: 'bot', botId: 'bot-0000000b' }, files: [{ id: 'g', name: 'other.md', mediaType: 'text/markdown', bytes: 3 }] },
    ].filter((c) => match(c as never)), whole: true }));
    const h = workFolderIpcHandlers(() => win, {
      wmuxDir: () => dir, bot: (id) => (id === BOT ? { id: BOT, engine: { kind: 'claude-sdk' }, folder: { path: work } } as unknown as BotProfile : null),
      folder: () => ({ ok: true, path: work }), open, held: () => [], pick: async () => null, room: () => ({ ownerCards, get: (_ws: string, id: string) => (id === 'c3' ? { id, kind: 'report', title: 'All fine', actor: { kind: 'bot', botId: 'bot-0000000b' }, routineRun: { routineId: 'r', wakeId: 'w', title: 'Morning' } } : null) }) as never, reveal,
    });
    expect(await h.files(owner, { botId: BOT, workspaceId: 'ws' })).toMatchObject({ ok: true, rows: [{ file: { name: 'report.md' } }] });
    // A bot that is gone still has its cards.
    expect(await h.files(owner, { botId: 'bot-0000000b', workspaceId: 'ws' })).toMatchObject({ ok: true, rows: [{ file: { name: 'other.md' } }] });
    const records = getBotFileRecords(dir);
    const abs = path.join(work, 'made.md');
    const call = records.writing(BOT, 'made.md', abs, { outside: false, content: 'x', clean: true });
    fs.writeFileSync(abs, 'x');
    records.ended(BOT, 'made.md', abs, call!, 'done');
    expect(await h.fileReveal(owner, { botId: BOT, ref: { kind: 'folder', path: 'made.md' } })).toEqual({ ok: true });
    for (const ref of [{ kind: 'folder', path: 'a.md' }, { kind: 'folder', path: '../x' }, { kind: 'report', workspaceId: 'ws', cardId: 'c1' }, {}]) expect((await h.fileReveal(owner, { botId: BOT, ref })).ok).toBe(false);
    expect(reveal).toHaveBeenCalledExactlyOnceWith(fs.realpathSync.native(abs));
    expect(await h.fileRead(owner, { botId: BOT, ref: { kind: 'folder', path: 'made.md' } })).toMatchObject({ ok: true, text: 'x' });
    // A report is read as its own bot's only.
    const report = { kind: 'report', workspaceId: 'ws', cardId: 'c3' };
    expect((await h.fileRead(owner, { botId: BOT, ref: report })).ok).toBe(false);
    expect(await h.fileRead(owner, { botId: 'bot-0000000b', ref: report })).toMatchObject({ ok: true, text: 'All fine' });
  });

  it('a report is masked as the chat masks it, a value stored after it was written too', async () => {
    const room = new RoomWriter({ dir: path.join(dir, 'rooms'), log: () => undefined });
    setRoutineRunProbe(() => ({ routineId: 'r', wakeId: 'w', title: 'Morning' }));
    try {
      const card = room.append({ workspaceId: 'ws', kind: 'report', actor: { kind: 'bot', workspaceId: 'ws', botId: BOT }, title: 'Keys', body: 'it is made-up-value-0123456789' });
      setRedactedSecrets([{ name: 'SHOP_KEY', value: 'made-up-value-0123456789' }]);
      const h = workFolderIpcHandlers(() => win, { wmuxDir: () => dir, bot: () => null, folder: () => ({ ok: true, path: work }), open, held: () => [], pick: async () => null, room: () => room });
      expect(await h.fileRead(owner, { botId: BOT, ref: { kind: 'report', workspaceId: 'ws', cardId: card!.id } })).toMatchObject({ ok: true, text: 'Keys\n\nit is [secret:SHOP_KEY]' });
    } finally {
      setRoutineRunProbe(null);
      __resetRedactedSecretsForTesting();
    }
  });

  it('copies in a registered drop, not a path the window names', async () => {
    fs.writeFileSync(path.join(dir, 'from.pdf'), 'pdf');
    expect((await make().put(owner, { botId: BOT, token: 'other', paths: [path.join(dir, 'from.pdf')] })).ok).toBe(false);
    expect(await make().put(owner, { botId: BOT, token: 'tok' })).toEqual({ ok: true, put: ['from.pdf'], refused: [] });
    expect(fs.readdirSync(work).sort()).toEqual(['a.md', 'from.pdf']);
    expect(await make().put(owner, { botId: BOT, token: 'many' })).toEqual({ ok: true, put: ['from-2.pdf'], refused: [], more: 7 });
  });
});
