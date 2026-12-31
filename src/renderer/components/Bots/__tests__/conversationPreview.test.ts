// The one-line preview of a chat in the list: a card main words by its code
// reads in the reader's language there too, not only in the chat.
import { describe, expect, it } from 'vitest';
import type { RoomCard } from '../../../../shared/room';
import { MEMORY_CARD_WORDS } from '../../../../shared/botSkill';
import { conversationPreview } from '../BotsPage';
import type { Conversation } from '../botsModel';

const t = (key: string, vars?: Record<string, string | number>): string => (vars ? `${key} ${JSON.stringify(vars)}` : key);
const card = {
  version: 1, id: 'c-1', seq: 1, workspaceId: 'ws-1', threadId: 'dm:bot-0000000a', kind: 'approval', at: 1,
  actor: { kind: 'bot', workspaceId: 'ws-1', botId: 'bot-0000000a' }, title: 'Let a bot\'s task use NPM_TOKEN?', notice: { code: 'key.ask', args: { keys: 'NPM_TOKEN' } },
} as RoomCard;

describe('conversationPreview', () => {
  it('words a question about a key, and leaves a card without a code as written', () => {
    const chat = (last: RoomCard): Conversation => ({ kind: 'bot', last } as unknown as Conversation);
    expect(conversationPreview(chat(card), t, [])).toBe('room.notice.key.ask {"keys":"NPM_TOKEN"}');
    expect(conversationPreview(chat({ ...card, notice: undefined }), t, [])).toBe(card.title);
  });

  it('words a bot\'s card for an app, beside a question about a key', () => {
    const app = { ...card, kind: 'login_request', title: 'Connect Gmail', notice: undefined, refs: { label: 'app', appId: 'gmail' } } as RoomCard;
    const chat = (last: RoomCard, elsewhere?: RoomCard): Conversation => ({ kind: 'bot', last, ...(elsewhere ? { elsewhere: { card: elsewhere, conversationId: 'g' } } : {}) } as unknown as Conversation);
    expect(conversationPreview(chat(app), t, [])).toBe('appRequest.card {"app":"Gmail"}');
    expect(conversationPreview(chat(card, app), t, [])).toBe('appRequest.card {"app":"Gmail"}');
    expect(conversationPreview(chat(app, card), t, [])).toBe('room.notice.key.ask {"keys":"NPM_TOKEN"}');
  });

  it('a note card\'s title is in the reader\'s language, as on the card', () => {
    const note = { version: 1, id: 'c9', seq: 9, workspaceId: 'w1', threadId: 'dm:bot-0000000a', kind: 'approval', state: 'open', at: 1, actor: { kind: 'bot', workspaceId: 'w1', botId: 'bot-0000000a' }, title: MEMORY_CARD_WORDS.notesAdd, body: `Dev asks: Keep this in my notes, as you asked.\n\n${MEMORY_CARD_WORDS.add} ${MEMORY_CARD_WORDS.notes}` } as unknown as Parameters<typeof chat>[0];
    expect(conversationPreview(chat(note), t, [])).toMatch(/^room\.approval\.memory\.notesAdd/);
  });
});
