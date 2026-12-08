// What the inbox gathers: a live bot's cards that wait on the owner (the
// Bots badge's predicate), a routine's "Couldn't start" card until it fires
// again, look around suggestions, and nothing while Bots is off.
import { describe, expect, it } from 'vitest';
import type { BotProfile } from '../../../shared/bot';
import type { LookSuggestion } from '../../../shared/botLookAround';
import type { RoomCard } from '../../../shared/room';
import { inboxItems, isNotStartedCard, type InboxSourcePorts } from '../inboxSources';

const NOW = 2_000_000_000;
const bot = (id: string, ws = 'ws-1') => ({ id, workspaceId: ws, enabled: true }) as unknown as BotProfile;
let seq = 0;
const card = (over: Partial<RoomCard>): RoomCard => ({
  version: 1, id: `c-${++seq}`, seq, workspaceId: 'ws-1', threadId: 'general', kind: 'question', at: NOW - 1000,
  actor: { kind: 'bot', workspaceId: 'ws-1', botId: 'bot-a' }, title: 'Which branch?', ...over,
} as RoomCard);

function ports(over: Partial<InboxSourcePorts> & { roomCards?: RoomCard[] } = {}): InboxSourcePorts {
  const roomCards = over.roomCards ?? [];
  return {
    factoryOn: () => true,
    bots: () => [bot('bot-a')],
    cards: (ws, match) => ({ cards: roomCards.filter((c) => c.workspaceId === ws && match(c)), whole: true }),
    suggestions: () => [],
    now: () => NOW,
    ...over,
  };
}

describe('inboxItems', () => {
  it('lists a live bot\'s open question, approval and proposal as to-dos', () => {
    const roomCards = [
      card({ kind: 'question', state: 'open' }),
      card({ kind: 'approval', state: 'open', title: 'Release 1.2' }),
      card({ kind: 'proposal', state: 'open' }),
      card({ kind: 'question', state: 'resolved' }),
      card({ kind: 'report' }),
    ];
    const { items } = inboxItems(ports({ roomCards }));
    expect(items.map((i) => i.cardKind)).toEqual(['question', 'approval', 'proposal']);
    expect(items.every((i) => i.todo && i.kind === 'card' && i.botId === 'bot-a')).toBe(true);
    expect(items[0]).toMatchObject({ key: `card:ws-1:${roomCards[0].id}`, target: { kind: 'card', workspaceId: 'ws-1', threadId: 'general', cardId: roomCards[0].id } });
  });

  it('lists only a bot\'s newest plan, and skips a removed bot\'s cards', () => {
    const old = card({ kind: 'plan', state: 'open', at: NOW - 5000 });
    const newer = card({ kind: 'plan', state: 'open', at: NOW - 100 });
    const gone = card({ kind: 'question', state: 'open', actor: { kind: 'bot', workspaceId: 'ws-1', botId: 'bot-gone' } });
    const { items } = inboxItems(ports({ roomCards: [old, newer, gone] }));
    expect(items.map((i) => i.target.kind === 'card' && i.target.cardId)).toEqual([newer.id]);
  });

  it('marks a guest-sourced card as outside text', () => {
    const { items } = inboxItems(ports({ roomCards: [card({ state: 'open', origin: 'guest' })] }));
    expect(items[0].outside).toBe(true);
  });

  it('lists a routine\'s "Couldn\'t start" card as news until it ages out', () => {
    const notStarted = card({ kind: 'routine', actor: { kind: 'system' }, title: "Couldn't start: nightly tests", refs: { routineId: 'r-abcdefgh', botId: 'bot-a' } });
    const other = card({ kind: 'routine', actor: { kind: 'system' }, title: 'Routine missed: nightly tests', refs: { routineId: 'r-abcdefgh', botId: 'bot-a' } });
    expect(isNotStartedCard(notStarted)).toBe(true);
    expect(isNotStartedCard(other)).toBe(false);
    const listed = inboxItems(ports({ roomCards: [notStarted, other] })).items;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ kind: 'routine', todo: false, key: `routine:ws-1:${notStarted.id}` });
    expect(inboxItems(ports({ roomCards: [notStarted], now: () => notStarted.at + 31 * 24 * 3_600_000 })).items).toEqual([]);
  });

  it('lists look around suggestions as outside news', () => {
    const s = { id: 's-1', botId: 'bot-a', title: 'Flaky test in CI', why: 'w', ask: 'a', createdAt: NOW - 50 } as LookSuggestion;
    const { items } = inboxItems(ports({ suggestions: (id) => (id === 'bot-a' ? [s] : []) }));
    expect(items).toEqual([expect.objectContaining({ key: 'look:bot-a:s-1', kind: 'look', todo: false, outside: true, target: { kind: 'look', botId: 'bot-a', suggestionId: 's-1' } })]);
  });

  it('lists nothing while Bots is off, and calls no kind complete', () => {
    const off = inboxItems(ports({ factoryOn: () => false, roomCards: [card({ state: 'open' })] }));
    expect(off.items).toEqual([]);
    expect([...off.complete]).toEqual([]);
  });

  it('lists nothing and calls nothing complete while the bot store is not running', () => {
    expect(inboxItems(ports({ bots: () => null, roomCards: [card({ state: 'open' })] }))).toEqual({ items: [], complete: new Set() });
  });

  it('keeps a to-do\'s signature through a bot\'s reaction', () => {
    const q = card({ state: 'open' });
    const before = inboxItems(ports({ roomCards: [q] })).items[0].sig;
    const after = inboxItems(ports({ roomCards: [{ ...q, changedSeq: q.seq + 5 }] })).items[0].sig;
    expect(after).toBe(before);
  });

  it('lists the cards of a room whose file could not be read, without calling cards complete', () => {
    const q = card({ state: 'open' });
    const r = inboxItems(ports({ cards: () => ({ cards: [q], whole: false }) }));
    expect(r.items).toHaveLength(1);
    expect([...r.complete]).toEqual(['look']);
  });

  it('calls a kind complete only when its store was read', () => {
    expect([...inboxItems(ports()).complete].sort()).toEqual(['card', 'look', 'routine']);
    expect([...inboxItems(ports({ cards: () => null })).complete]).toEqual(['look']);
    expect([...inboxItems(ports({ suggestions: () => null })).complete].sort()).toEqual(['card', 'routine']);
  });
});
