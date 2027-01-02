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
import { ROOM_LIMITS, type ThreadId } from '../../../../shared/room';
import { RoomWriter } from '../../../factory/roomWriter';
import { __resetRedactedSecretsForTesting, setRedactedSecrets } from '../../../factory/secretRedaction';
import { linkedMessage, registerRoomIpcHandlers, type ConversationSearchScope } from '../room.handler';

const WS = 'ws-link-1';
const BOT = 'bot-0000000a';
const GROUP = 'grp-0000000c';
const DM = `dm:${BOT}`;
const DAY = 86_400_000;

describe('ROOM_MESSAGE', () => {
  let dir: string;
  let writer: RoomWriter;
  let clock = Date.now();
  const scope: ConversationSearchScope = { workspaceIds: [WS], generalGroup: () => null, soleBot: () => null };
  const open = () => new RoomWriter({ dir, log: () => undefined, now: () => clock });
  beforeEach(() => {
    ipcHandlers.clear();
    clock = Date.now();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-room-message-'));
    writer = open();
  });
  afterEach(() => {
    __resetRedactedSecretsForTesting();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const say = (threadId: string, title: string, more: object = {}) =>
    writer.append({ workspaceId: WS, threadId: threadId as ThreadId, kind: 'human', actor: { kind: 'human' }, title, ...more })!;
  const get = (cardId: unknown, workspaceId: unknown = WS, over: Partial<ConversationSearchScope> = {}) => linkedMessage({ workspaceId, cardId }, writer, { ...scope, ...over });
  const titles = (r: ReturnType<typeof get>) => (r.ok ? r.cards.map((c) => c.title) : r.code);

  it('answers the main window alone', async () => {
    const webContents = { id: 1, mainFrame: { name: 'main' } };
    const dispose = registerRoomIpcHandlers(() => ({ isDestroyed: () => false, webContents }) as never, { writer: () => writer, searchScope: () => scope });
    const card = say(DM, 'zebra crossing');
    const handler = ipcHandlers.get(IPC.ROOM_MESSAGE) as (e: unknown, raw: unknown) => Promise<unknown>;
    const ask = { workspaceId: WS, cardId: card.id };
    expect(await handler({ sender: { id: 2 }, senderFrame: webContents.mainFrame }, ask)).toMatchObject({ ok: false, code: 'operator_only' });
    expect(await handler({ sender: webContents, senderFrame: { name: 'iframe' } }, ask)).toMatchObject({ ok: false, code: 'operator_only' });
    expect(await handler({ sender: webContents, senderFrame: webContents.mainFrame }, ask)).toMatchObject({ ok: true, cardId: card.id, conversation: { kind: 'bot', id: BOT } });
    dispose();
    expect(ipcHandlers.has(IPC.ROOM_MESSAGE)).toBe(false);
  });

  it('gives the message with up to five on each side of its own thread, and says whether there are more', () => {
    const cards = Array.from({ length: 20 }, (_, i) => { say('general', `elsewhere ${i}`); return say(DM, `m${i}`); });
    expect(titles(get(cards[10].id))).toEqual(['m5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11', 'm12', 'm13', 'm14', 'm15']);
    expect(get(cards[10].id)).toMatchObject({ threadId: DM, earlier: true, later: true });
    expect([titles(get(cards[0].id)), get(cards[0].id)]).toMatchObject([['m0', 'm1', 'm2', 'm3', 'm4', 'm5'], { earlier: false, later: true }]);
    expect([titles(get(cards[19].id)), get(cards[19].id)]).toMatchObject([['m14', 'm15', 'm16', 'm17', 'm18', 'm19'], { earlier: true, later: false }]);
    expect(get(cards[5].id)).toMatchObject({ earlier: false });
    expect(get(cards[14].id)).toMatchObject({ later: false });
  });

  it('says whose chat it is, as the Bots list\'s search does', () => {
    const own = say(`group:${GROUP}`, 'in the group');
    const room = say('general', 'in the room');
    const work = say('handoff:h-1', 'work', { kind: 'fact', actor: { kind: 'system' }, refs: { handoffId: 'h-1', botId: BOT, threadId: DM } });
    expect(get(own.id)).toMatchObject({ conversation: { kind: 'group', id: GROUP } });
    expect(get(work.id)).toMatchObject({ conversation: { kind: 'bot', id: BOT }, threadId: 'handoff:h-1' });
    expect(get(room.id)).toMatchObject({ ok: true, conversation: null });
    expect(get(room.id, WS, { soleBot: () => BOT })).toMatchObject({ conversation: { kind: 'bot', id: BOT } });
    expect(get(room.id, WS, { soleBot: () => BOT, generalGroup: () => GROUP })).toMatchObject({ conversation: { kind: 'group', id: GROUP } });
    // Several bots and no group chat in the room: as in the chats, a message
    // stands in the 1:1 of the bot that wrote it, or that it was for.
    const other = 'bot-0000000b';
    const wrote = say('general', 'by a bot', { kind: 'status', actor: { kind: 'bot', workspaceId: WS, botId: other } });
    const told = say('general', 'to a bot', { refs: { botId: other } });
    for (const card of [wrote, told]) {
      expect(get(card.id)).toMatchObject({ conversation: { kind: 'bot', id: other } });
      expect(get(card.id, WS, { generalGroup: () => GROUP })).toMatchObject({ conversation: { kind: 'group', id: GROUP } });
    }
  });

  it('shows a message as the chat does now: a value stored as a secret since is masked', () => {
    const before = say(DM, 'the key is walnut-garden-58-lantern');
    const card = say(DM, 'plain');
    setRedactedSecrets([{ name: 'SHOP_KEY', value: 'walnut-garden-58-lantern' }]);
    expect(titles(get(before.id))).toEqual(['the key is [secret:SHOP_KEY]', 'plain']);
    expect(JSON.stringify(get(card.id))).not.toContain('walnut');
  });

  it('tells a message that is no longer kept from a file that could not be read', () => {
    const card = say(DM, 'old');
    clock += (ROOM_LIMITS.RETAIN_DAYS + 1) * DAY;
    writer = open();
    say(DM, 'new');
    expect(titles(get(card.id))).toBe('gone');
    expect(titles(get('c-never'))).toBe('gone');
    // Of another workspace: not by its id alone.
    const mine = say(DM, 'mine');
    expect(titles(get(mine.id, 'ws-other'))).toBe('gone');
    // A part of the file is damaged: the message may have been in it.
    const file = fs.readdirSync(dir).map((f) => path.join(dir, f)).find((f) => f.endsWith('.jsonl'))!;
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"title":"mine"', '"title:mine'));
    writer = open();
    expect(titles(get(mine.id))).toBe('unreadable');
    // One written since then was not in the damaged part.
    clock = Date.now() - 1000;
    fs.appendFileSync(file, '{"torn\n');
    writer = open();
    expect(titles(get(`c-${Date.now().toString(36)}0123456789`))).toBe('gone');
    expect(titles(get(`c-${(clock - DAY).toString(36)}0123456789`))).toBe('unreadable');
    fs.rmSync(file);
    fs.mkdirSync(file);
    writer = open();
    expect(titles(get(mine.id))).toBe('unreadable');
  });

  it('refuses what names no message, and waits for the rooms', () => {
    const card = say(DM, 'x');
    for (const id of [undefined, 7, '', 'a/b', '../c', 'c 1', 'x'.repeat(65)]) expect(titles(get(id)), String(id)).toBe('invalid');
    for (const ws of [undefined, 7, '../x', '']) expect(linkedMessage({ workspaceId: ws, cardId: card.id }, writer, scope), String(ws)).toMatchObject({ code: 'invalid' });
    expect(linkedMessage(null, writer, scope)).toMatchObject({ code: 'invalid' });
    expect(linkedMessage({ workspaceId: WS, cardId: card.id }, null, scope)).toMatchObject({ code: 'not_started' });
  });
});
