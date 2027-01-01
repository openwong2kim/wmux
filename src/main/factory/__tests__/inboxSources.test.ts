// What the inbox gathers: a live bot's cards that wait on the owner (the
// Bots badge's predicate), a routine's "Couldn't start" card until it fires
// again, look around suggestions, and nothing while Bots is off.
import { describe, expect, it } from 'vitest';
import type { BotProfile } from '../../../shared/bot';
import type { LookSuggestion } from '../../../shared/botLookAround';
import type { WorkItem } from '../../../shared/botWorkItem';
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
    workItems: () => [],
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

  it('the question about a stopped task is a to-do that opens the task\'s thread, with the notice its words come from', () => {
    const notice = { code: 'gate.stopped', args: { title: 'Fix the README' } };
    const asked = card({ state: 'open', threadId: 'task:wtask-a1', refs: { taskId: 'wtask-a1' }, notice });
    const { items } = inboxItems(ports({ roomCards: [asked] }));
    expect(items).toEqual([expect.objectContaining({ todo: true, botId: 'bot-a', notice, target: { kind: 'card', workspaceId: 'ws-1', threadId: 'task:wtask-a1', cardId: asked.id } })]);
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

  it('a long skill that waits to be read is a to-do until it is decided', () => {
    const line = card({ kind: 'fact', actor: { kind: 'system' }, title: 'A skill waits for you to read it: report 1.0.0', refs: { botId: 'bot-a' }, notice: { code: 'skill.toRead', args: { skill: 'report' } }, state: 'open' });
    expect(inboxItems(ports({ roomCards: [line] })).items).toMatchObject([{ kind: 'card', cardKind: 'approval', todo: true, botId: 'bot-a', target: { cardId: line.id } }]);
    expect(inboxItems(ports({ roomCards: [{ ...line, state: 'resolved' }] })).items).toEqual([]);
  });

  it('lists a routine\'s "Couldn\'t start" card as news until it ages out', () => {
    const notStarted = card({ kind: 'routine', actor: { kind: 'system' }, title: "Couldn't start: nightly tests", refs: { routineId: 'r-abcdefgh', botId: 'bot-a' } });
    const other = card({ kind: 'routine', actor: { kind: 'system' }, title: 'Routine missed: nightly tests', refs: { routineId: 'r-abcdefgh', botId: 'bot-a' } });
    expect(isNotStartedCard(notStarted)).toBe(true);
    expect(isNotStartedCard(other)).toBe(false);
    // So is a report from the owner's apps that did not come.
    const noReport = card({ kind: 'routine', actor: { kind: 'system' }, title: 'No report: mail', refs: { routineId: 'r-abcdefgh', botId: 'bot-a' }, notice: { code: 'app.routineFailed', args: { why: 'sign_in' } } });
    expect(inboxItems(ports({ roomCards: [noReport] })).items).toMatchObject([{ kind: 'routine', todo: false, title: 'No report: mail' }]);
    const listed = inboxItems(ports({ roomCards: [notStarted, other] })).items;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ kind: 'routine', todo: false, key: `routine:ws-1:${notStarted.id}` });
    expect(inboxItems(ports({ roomCards: [notStarted], now: () => notStarted.at + 31 * 24 * 3_600_000 })).items).toEqual([]);
    // Run again on it resolves it: no longer news.
    expect(inboxItems(ports({ roomCards: [{ ...notStarted, state: 'resolved' }] })).items).toEqual([]);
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
    expect([...r.complete].sort()).toEqual(['item', 'look']);
  });

  it('calls a kind complete only when its store was read', () => {
    expect([...inboxItems(ports()).complete].sort()).toEqual(['card', 'item', 'look', 'routine']);
    expect([...inboxItems(ports({ cards: () => null })).complete].sort()).toEqual(['item', 'look']);
    expect([...inboxItems(ports({ suggestions: () => null })).complete].sort()).toEqual(['card', 'item', 'routine']);
    expect([...inboxItems(ports({ workItems: () => null })).complete].sort()).toEqual(['card', 'look', 'routine']);
  });
});

describe('inboxItems: access requests', () => {
  it("lists an open access request in a live bot's 1:1 as a to-do, never a closed one or another bot's", () => {
    const open = card({ kind: 'access_request', state: 'open', threadId: 'dm:bot-a', actor: { kind: 'system' }, title: 'People asked Lead to work' });
    const closed = card({ kind: 'access_request', state: 'resolved', threadId: 'dm:bot-a', actor: { kind: 'system' } });
    const gone = card({ kind: 'access_request', state: 'open', threadId: 'dm:bot-gone', actor: { kind: 'system' } });
    const { items, complete } = inboxItems(ports({ roomCards: [open, closed, gone] }));
    expect(items.map((i) => i.key)).toEqual([`card:ws-1:${open.id}`]);
    expect(items[0]).toMatchObject({ kind: 'card', todo: true, botId: 'bot-a', cardKind: 'access_request', target: { kind: 'card', threadId: 'dm:bot-a', cardId: open.id } });
    expect(complete.has('card')).toBe(true);
  });
});

describe('inboxItems: work items', () => {
  const DAY = 86_400_000;
  let n = 0;
  const item = (over: Partial<WorkItem>): WorkItem => ({
    n: ++n, title: 'Rewrite the build', status: 'working', revision: 3, links: [], createdAt: NOW - 40 * DAY, updatedAt: NOW - DAY, events: [], ...over,
  });

  it('lists waiting and stale items as news, keyed by bot and number, with status and revision as the signature', () => {
    const waiting = item({ status: 'waiting', waitingOn: 'CI', updatedAt: NOW - DAY });
    const staleWorking = item({ status: 'working', updatedAt: NOW - 6 * DAY });
    const stalePlanned = item({ status: 'planned', updatedAt: NOW - 16 * DAY });
    const fresh = [item({ status: 'working' }), item({ status: 'planned', updatedAt: NOW - 10 * DAY })];
    const closed = [item({ status: 'done', updatedAt: NOW - 90 * DAY, closedAt: NOW - 50 * DAY }), item({ status: 'cancelled', updatedAt: NOW - 90 * DAY })];
    const { items } = inboxItems(ports({ workItems: (id) => (id === 'bot-a' ? [waiting, staleWorking, stalePlanned, ...fresh, ...closed] : []) }));
    expect(items.map((i) => i.key)).toEqual([`item:bot-a:${waiting.n}`, `item:bot-a:${staleWorking.n}`, `item:bot-a:${stalePlanned.n}`]);
    expect(items[0]).toMatchObject({ kind: 'item', todo: false, at: waiting.updatedAt, sig: 'waiting:3', botId: 'bot-a', workspaceId: 'ws-1', target: { kind: 'item', botId: 'bot-a', n: waiting.n } });
    expect(items[0].outside).toBeUndefined();
    // Why each is news: what it waits on, or the days it has sat.
    expect(items[0].itemState).toEqual({ waitingOn: 'CI' });
    expect(items[1].itemState).toEqual({ staleDays: 6 });
    expect(items[2].itemState).toEqual({ staleDays: 16 });
    // Going stale reads as new: its time is when it went stale.
    expect(items[1].at).toBe(staleWorking.updatedAt + 5 * DAY);
    expect(items[2].at).toBe(stalePlanned.updatedAt + 15 * DAY);
  });

  it('labels the question card its needs_you item asked with, on that one to-do row', () => {
    const q = card({ kind: 'question', state: 'open', refs: { handoffId: 'h-1' } });
    const other = card({ kind: 'question', state: 'open', refs: { handoffId: 'h-2' } });
    const asks = item({ status: 'needs_you', title: 'Ship the release', links: [{ kind: 'task', id: 't-1' }, { kind: 'ask', id: 'h-1' }] });
    const unlabeled = inboxItems(ports({ roomCards: [q, other] })).items;
    const { items } = inboxItems(ports({ roomCards: [q, other], workItems: (id) => (id === 'bot-a' ? [asks] : []) }));
    expect(items.map((i) => i.key)).toEqual([`card:ws-1:${q.id}`, `card:ws-1:${other.id}`]);
    expect(items[0]).toMatchObject({ kind: 'card', todo: true, workItem: { n: asks.n, title: 'Ship the release' } });
    expect(items[1].workItem).toBeUndefined();
    // Not a change the owner answers: a snooze until it changes holds.
    expect(items[0].sig).toBe(unlabeled[0].sig);
  });

  it('labels only from an item that still waits on the owner, of the bot that asked', () => {
    const q = card({ kind: 'question', state: 'open', refs: { handoffId: 'h-1' } });
    const ask = [{ kind: 'ask' as const, id: 'h-1' }];
    const read = (workItems: InboxSourcePorts['workItems']) => inboxItems(ports({ roomCards: [q], bots: () => [bot('bot-a'), bot('bot-b')], workItems })).items;
    expect(read(() => [item({ status: 'working', links: ask })])[0].workItem).toBeUndefined();
    expect(read((id) => (id === 'bot-b' ? [item({ status: 'needs_you', links: ask })] : []))[0].workItem).toBeUndefined();
    // A store that cannot be read labels nothing; the card is still listed.
    const unread = read(() => null);
    expect(unread.map((i) => i.key)).toEqual([`card:ws-1:${q.id}`]);
    expect(unread[0].workItem).toBeUndefined();
  });

  it('never lists an item that waits on the owner, however old', () => {
    const { items } = inboxItems(ports({ workItems: () => [item({ status: 'needs_you', updatedAt: NOW - 50 * DAY, links: [{ kind: 'ask', id: 'h-1' }] })] }));
    expect(items).toEqual([]);
  });

  it('ages an item\'s row out once its time is older than a mark lasts', () => {
    // Stale since NOW - 25 days: still listed. Since NOW - 31 days: gone.
    expect(inboxItems(ports({ workItems: () => [item({ status: 'working', updatedAt: NOW - 30 * DAY })] })).items).toHaveLength(1);
    expect(inboxItems(ports({ workItems: () => [item({ status: 'working', updatedAt: NOW - 36 * DAY })] })).items).toEqual([]);
    expect(inboxItems(ports({ workItems: () => [item({ status: 'waiting', waitingOn: 'CI', updatedAt: NOW - 36 * DAY })] })).items).toEqual([]);
  });

  it('still lists one bot\'s items when another bot\'s look around store is not running', () => {
    const r = inboxItems(ports({
      bots: () => [bot('bot-a'), bot('bot-b')],
      suggestions: () => null,
      workItems: (id) => (id === 'bot-b' ? [item({ status: 'waiting', waitingOn: 'review' })] : []),
    }));
    expect(r.items.map((i) => i.botId)).toEqual(['bot-b']);
    expect(r.complete.has('item')).toBe(true);
  });
});
