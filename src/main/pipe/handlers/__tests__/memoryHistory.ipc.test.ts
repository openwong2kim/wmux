// The notes history over IPC: the main window only; Undo takes a note's
// approval with it, and tells the profile to read again.
import { foldersOfOrigins, setSavedTextFolders } from '../../../factory/conversationMarks';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sender = vi.hoisted(() => ({ allowed: true, seenThrows: false }));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false, on: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() }, BrowserWindow: class {} }));
vi.mock('../../../ipc/mainWindowSender', () => ({ isMainWindowSender: () => sender.allowed }));
vi.mock('../../../factory/botMemoryTidy', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../factory/botMemoryTidy')>();
  return {
    ...real,
    markNotesSeen: (...args: Parameters<typeof real.markNotesSeen>) => {
      if (sender.seenThrows) throw new Error('the tidy-up state could not be written');
      return real.markNotesSeen(...args);
    },
  };
});

import { ipcMain } from 'electron';
import type { BotEventPayload } from '../../../../shared/bot';
import { BOT_MEMORY_IPC, type MemoryHistoryResult } from '../../../../shared/botMemory';
import { MEMORY_TIDY_IPC } from '../../../../shared/botMemoryTidy';
import { applyMemoryChange, commitTidy, readMemoryView, readTidyInput, updateMemory } from '../../../factory/botMemory';
import { approvedKeys, recordApprovedEntry } from '../../../factory/botMemoryTidy';
import { SAVED_FROM_IPC } from '../../../../shared/botSavedFrom';
import { getSavedFrom } from '../../../factory/savedFrom';
import { registerMemoryIpc } from '../memory.rpc';

const BOT = 'bot-0000000a';
let dir = '';
let emit = vi.fn<(payload: BotEventPayload) => void>();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-memory-history-ipc-'));
  sender.allowed = true;
  sender.seenThrows = false;
  emit = vi.fn();
  vi.mocked(ipcMain.handle).mockClear();
  registerMemoryIpc(() => null, { wmuxDir: () => dir, emit });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function call(channel: string, req: unknown): Promise<unknown> {
  const h = vi.mocked(ipcMain.handle).mock.calls.find(([c]) => c === channel)?.[1];
  if (!h) throw new Error(`no handler for ${channel}`);
  return Promise.resolve(h({} as never, req));
}

beforeEach(() => setSavedTextFolders((o) => getSavedFrom(dir).foldersOf(o)));
afterEach(() => setSavedTextFolders(null));

describe('history IPC', () => {
  it('answers only the main window', async () => {
    sender.allowed = false;
    expect(await call(BOT_MEMORY_IPC.history, { botId: BOT })).toMatchObject({ ok: false });
    expect(await call(BOT_MEMORY_IPC.historyUndo, { botId: BOT, id: 'x' })).toMatchObject({ ok: false });
  });

  it('refuses a request without a bot or a row', async () => {
    expect(await call(BOT_MEMORY_IPC.history, {})).toMatchObject({ ok: false });
    expect(await call(BOT_MEMORY_IPC.historyUndo, { botId: BOT })).toMatchObject({ ok: false });
    expect(await call(BOT_MEMORY_IPC.historyUndo, { botId: BOT, id: 'x'.repeat(65) })).toMatchObject({ ok: false });
  });

  it('lists the rows and undoes one, telling the profile', async () => {
    updateMemory(dir, 'memory', BOT, { action: 'add', text: 'Keep this note.' });
    updateMemory(dir, 'memory', BOT, { action: 'remove', match: 'Keep' });
    const res = (await call(BOT_MEMORY_IPC.history, { botId: BOT })) as MemoryHistoryResult;
    expect(res.ok && res.rows.map((r) => r.kind)).toEqual(['bot', 'bot']);
    const id = res.ok ? res.rows[0].id : '';
    expect(await call(BOT_MEMORY_IPC.historyUndo, { botId: BOT, id })).toEqual({ ok: true });
    expect(readMemoryView(dir, 'memory', BOT).entries).toEqual(['Keep this note.']);
    expect(emit).toHaveBeenCalledWith({ type: 'memory-changed', botId: BOT });
  });

  it("takes an approved note's approval with it when an Undo takes the note out", async () => {
    applyMemoryChange(dir, 'memory', BOT, { action: 'add', text: 'Approved note.' });
    recordApprovedEntry(dir, BOT, 'Approved note.');
    expect(approvedKeys(dir, BOT, ['Approved note.']).size).toBe(1);
    const res = (await call(BOT_MEMORY_IPC.history, { botId: BOT })) as MemoryHistoryResult;
    const id = res.ok ? res.rows[0].id : '';
    expect(await call(BOT_MEMORY_IPC.historyUndo, { botId: BOT, id })).toEqual({ ok: true });
    expect(readMemoryView(dir, 'memory', BOT).entries).toEqual([]);
    expect(approvedKeys(dir, BOT, ['Approved note.']).size).toBe(0);
  });

  it('reports a committed Undo as done, and tells the profile, when housekeeping after it fails', async () => {
    updateMemory(dir, 'memory', BOT, { action: 'add', text: 'Keep this note.' });
    updateMemory(dir, 'memory', BOT, { action: 'remove', match: 'Keep' });
    const res = (await call(BOT_MEMORY_IPC.history, { botId: BOT })) as MemoryHistoryResult;
    sender.seenThrows = true;
    expect(await call(BOT_MEMORY_IPC.historyUndo, { botId: BOT, id: res.ok ? res.rows[0].id : '' })).toEqual({ ok: true });
    expect(readMemoryView(dir, 'memory', BOT).entries).toEqual(['Keep this note.']);
    expect(emit).toHaveBeenCalledWith({ type: 'memory-changed', botId: BOT });
  });

  it('reports the tidy Undo as done when housekeeping after it fails', async () => {
    updateMemory(dir, 'memory', BOT, { action: 'add', text: 'Alpha one.' });
    updateMemory(dir, 'memory', BOT, { action: 'add', text: 'Alpha two.' });
    const input = readTidyInput(dir, BOT)!;
    const at = Date.now();
    commitTidy(dir, BOT, input.snapshot, ['Alpha merged.'], { at, ops: [{ kind: 'merge', originals: ['Alpha one.', 'Alpha two.'], text: 'Alpha merged.' }] }, input.ownerGen);
    sender.seenThrows = true;
    expect(await call(MEMORY_TIDY_IPC.undo, { botId: BOT, at })).toMatchObject({ ok: true });
    expect(emit).toHaveBeenCalledWith({ type: 'memory-changed', botId: BOT });
  });

  it('says why a row cannot be undone', async () => {
    updateMemory(dir, 'memory', BOT, { action: 'add', text: 'v1' });
    updateMemory(dir, 'memory', BOT, { action: 'replace', match: 'v1', text: 'v2' });
    updateMemory(dir, 'memory', BOT, { action: 'replace', match: 'v2', text: 'v3' });
    const res = (await call(BOT_MEMORY_IPC.history, { botId: BOT })) as MemoryHistoryResult;
    const row = res.ok ? res.rows[1] : null;
    expect(row).toMatchObject({ undoable: false, why: 'changed' });
    expect(await call(BOT_MEMORY_IPC.historyUndo, { botId: BOT, id: row?.id })).toMatchObject({ ok: false, why: 'changed' });
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('where saved words come from, over IPC', () => {
  it('answers only the main window: the folders, one press that ends them, and the way back', async () => {
    expect(getSavedFrom(dir).saving(BOT, 'Acme owes 82,000', ['/docs/Bills'])).toBe(true);
    const req = { botId: BOT, texts: ['Acme owes 82,000', 7] };
    sender.allowed = false;
    for (const c of [SAVED_FROM_IPC.read, SAVED_FROM_IPC.set]) expect(await call(c, { ...req, private: false })).toEqual({ ok: false });
    expect(await call(SAVED_FROM_IPC.elsewhere, req)).toEqual([]);
    sender.allowed = true;
    expect(await call(SAVED_FROM_IPC.read, req)).toEqual({ ok: true, folders: ['/docs/Bills'] });
    expect(await call(SAVED_FROM_IPC.set, req)).toEqual({ ok: false });
    expect(await call(SAVED_FROM_IPC.set, { ...req, private: false })).toEqual({ ok: true });
    expect(await call(SAVED_FROM_IPC.read, req)).toEqual({ ok: true, folders: null });
    expect(await call(SAVED_FROM_IPC.set, { ...req, private: true })).toEqual({ ok: true });
    expect(await call(SAVED_FROM_IPC.read, req)).toEqual({ ok: true, folders: ['/docs/Bills'] });
    expect(emit).toHaveBeenCalledTimes(2);
  });
});
