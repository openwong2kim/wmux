import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => { ipcHandlers.set(channel, fn); }),
    removeHandler: vi.fn((channel: string) => { ipcHandlers.delete(channel); }),
  },
}));

import { IPC } from '../../../../shared/constants';
import { RoomWriter } from '../../../factory/roomWriter';
import { CONVERSATION_SNIPPET_MAX, registerRoomIpcHandlers, searchConversations, type ConversationSearchScope } from '../room.handler';

const WS = 'ws-search-1';
const BOT_A = 'bot-0000000a';
const BOT_B = 'bot-0000000b';
const GROUP = 'grp-0000000c';

describe('ROOM_SEARCH_CONVERSATIONS', () => {
  let dir: string;
  let writer: RoomWriter;
  const scope: ConversationSearchScope = { workspaceIds: [WS], generalGroup: () => null, soleBot: () => null };
  beforeEach(() => {
    ipcHandlers.clear();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-room-search-'));
    writer = new RoomWriter({ dir, log: () => undefined });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const say = (threadId: string, title: string, body?: string) =>
    writer.append({ workspaceId: WS, threadId: threadId as never, kind: 'human', actor: { kind: 'human' }, title, ...(body ? { body } : {}) });

  it('refuses a sender that is not the main window', async () => {
    const webContents = { id: 1, mainFrame: { name: 'main' } };
    const dispose = registerRoomIpcHandlers(() => ({ isDestroyed: () => false, webContents }) as never, { writer: () => writer, searchScope: () => scope });
    say(`dm:${BOT_A}`, 'zebra crossing');
    const handler = ipcHandlers.get(IPC.ROOM_SEARCH_CONVERSATIONS) as (e: unknown, raw: unknown) => Promise<unknown>;
    expect(await handler({ sender: { id: 2 }, senderFrame: webContents.mainFrame }, { query: 'zebra' })).toMatchObject({ ok: false, code: 'operator_only' });
    expect(await handler({ sender: webContents, senderFrame: { name: 'iframe' } }, { query: 'zebra' })).toMatchObject({ ok: false, code: 'operator_only' });
    expect(await handler({ sender: webContents, senderFrame: webContents.mainFrame }, { query: 'zebra' })).toMatchObject({ ok: true, matches: [{ kind: 'bot', id: BOT_A }] });
    dispose();
  });

  it('refuses bad input and matches nothing for an empty query', () => {
    say(`dm:${BOT_A}`, 'zebra');
    expect(searchConversations({ query: 42 }, writer, scope)).toMatchObject({ ok: false, code: 'invalid' });
    expect(searchConversations(null, writer, scope)).toMatchObject({ ok: false, code: 'invalid' });
    expect(searchConversations({ query: 'x'.repeat(201) }, writer, scope)).toMatchObject({ ok: false, code: 'invalid' });
    expect(searchConversations({ query: 'a b c d e f g h i' }, writer, scope)).toMatchObject({ ok: false, code: 'invalid' });
    expect(searchConversations({ query: '   ' }, writer, scope)).toEqual({ ok: true, matches: [] });
    expect(searchConversations({ query: 'zebra' }, null, scope)).toEqual({ ok: true, matches: [] });
  });

  it('returns one bounded one-line snippet per conversation, newest match first', () => {
    say(`dm:${BOT_A}`, 'old zebra');
    say(`group:${GROUP}`, 'group zebra');
    const newest = say(`dm:${BOT_A}`, 'note', `${'a'.repeat(500)}\nthe zebra\nline ${'b'.repeat(500)}`);
    say(`dm:${BOT_B}`, 'nothing here');
    const r = searchConversations({ query: '  ZEBRA ' }, writer, scope);
    if (!r.ok) throw new Error('refused');
    expect(r.matches.map((m) => `${m.kind}:${m.id}`)).toEqual([`bot:${BOT_A}`, `group:${GROUP}`]);
    const snippet = r.matches[0].snippet;
    expect(snippet.length).toBeLessThanOrEqual(CONVERSATION_SNIPPET_MAX);
    expect(snippet).toContain('zebra');
    expect(snippet).not.toMatch(/\n/);
    expect(Object.keys(r.matches[0]).sort()).toEqual(['at', 'cardId', 'id', 'kind', 'snippet', 'workspaceId']);
    expect(r.matches[0]).toMatchObject({ workspaceId: WS, cardId: newest!.id, at: newest!.at });
  });

  it('a link to a message stands as its label in the snippet', () => {
    say(`dm:${BOT_A}`, 'the zebra of [2 Dec](wmux:message/c-1) again');
    expect(searchConversations({ query: 'zebra' }, writer, scope)).toMatchObject({ matches: [{ snippet: 'the zebra of 2 Dec again' }] });
    // Also where the excerpt begins inside the link, and its address is not found.
    say(`dm:${BOT_A}`, 'note', `${'a '.repeat(80)}[2 Dec](wmux:message/c-${'f'.repeat(50)}) and the okapi`);
    const r = searchConversations({ query: 'okapi' }, writer, scope);
    expect(r.ok && r.matches[0].snippet).toMatch(/2 Dec and the okapi$/);
    expect(r.ok && r.matches[0].snippet).not.toMatch(/fff|[[\]()]/);
    for (const query of ['wmux:message', 'fff']) expect(searchConversations({ query }, writer, scope), query).toEqual({ ok: true, matches: [] });
  });

  it('a chatty conversation does not hide an older match in another', () => {
    say(`dm:${BOT_B}`, 'zebra once');
    for (let i = 0; i < 120; i += 1) say(`dm:${BOT_A}`, `zebra ${i}`);
    const r = searchConversations({ query: 'zebra' }, writer, scope);
    expect(r.ok && r.matches.map((m) => m.id)).toEqual([BOT_A, BOT_B]);
  });

  it('maps General to its group chat, else to a lone bot, else drops it', () => {
    say('general', 'zebra in general');
    expect(searchConversations({ query: 'zebra' }, writer, scope)).toEqual({ ok: true, matches: [] });
    expect(searchConversations({ query: 'zebra' }, writer, { ...scope, soleBot: () => BOT_A })).toMatchObject({ matches: [{ kind: 'bot', id: BOT_A }] });
    expect(searchConversations({ query: 'zebra' }, writer, { ...scope, generalGroup: () => GROUP, soleBot: () => BOT_A })).toMatchObject({ matches: [{ kind: 'group', id: GROUP }] });
  });
});
