// A bot's work items as cards in its 1:1: which show, what each card reads
// (its state, its one line, its pull requests, the question it waits on),
// where it sits, and how many count as new.
import { describe, expect, it } from 'vitest';
import type { WorkItemView } from '../../../../shared/botWorkItem';
import type { RoomCard, ThreadId } from '../../../../shared/room';
import type { TimelineItem } from '../botsTimeline';
import { withWorkflows } from '../botsWorkflow';
import { chatWorkItems, countNewItems, groupWorkItems, itemCardView, oldestShown, withWorkItems } from '../botsItems';

const DM = 'dm:bot-0000000a' as ThreadId;

function item(p: Partial<WorkItemView> = {}): WorkItemView {
  return { n: 1, title: 'Fix the login bug', status: 'working', revision: 1, links: [], createdAt: 1_000, updatedAt: 2_000, events: [], stale: false, ...p };
}

const card = (id: string, at: number): RoomCard => ({ version: 1, id, seq: 1, workspaceId: 'w1', threadId: DM, kind: 'opinion', at, actor: { kind: 'bot', workspaceId: 'w1', botId: 'bot-0000000a' }, title: id });
const msg = (id: string, at: number, continuation: boolean): TimelineItem => ({ kind: 'message', key: id, card: card(id, at), continuation, runEnd: !continuation, waiting: false });

describe('itemCardView', () => {
  it('an item in progress reads the bot\'s note under its title', () => {
    expect(itemCardView(item({ note: '  Reading the auth module  ' }))).toEqual({
      status: 'working', held: null, line: 'Reading the auth module', prs: [], askCardId: null, lastAt: 2_000,
    });
  });

  it('a waiting item reads what it waits on, else its note', () => {
    expect(itemCardView(item({ status: 'waiting', waitingOn: 'CI on #12', note: 'n' })).line).toBe('CI on #12');
    expect(itemCardView(item({ status: 'waiting', note: 'n' })).line).toBe('n');
  });

  it('a held worker\'s item reads Waiting with its wait; a closed one is never held', () => {
    expect(itemCardView(item(), { kind: 'limit', resetsAt: 5 })).toMatchObject({ status: 'waiting', held: { kind: 'limit', resetsAt: 5 } });
    expect(itemCardView(item({ status: 'done', closedAt: 3_000 }), { kind: 'provider' })).toMatchObject({ status: 'done', held: null, lastAt: 3_000 });
  });

  it('its tasks\' pull requests, gone links left out; the question only while it needs the owner', () => {
    const links: WorkItemView['links'] = [
      { kind: 'task', id: 'wtask-1', pr: { number: 12, state: 'merged' } },
      { kind: 'task', id: 'wtask-2', gone: true, pr: { number: 13, state: 'open' } },
      { kind: 'task', id: 'wtask-3' },
      { kind: 'ask', id: 'h-1', cardId: 'card-9' },
    ];
    expect(itemCardView(item({ links })).prs).toEqual([{ taskId: 'wtask-1', number: 12, state: 'merged' }]);
    expect(itemCardView(item({ links })).askCardId).toBeNull();
    expect(itemCardView(item({ links, status: 'needs_you' })).askCardId).toBe('card-9');
    expect(itemCardView(item({ status: 'needs_you', links: [{ kind: 'ask', id: 'h-1' }] })).askCardId).toBeNull();
  });
});

describe('groupWorkItems', () => {
  it('neighbours are one list keyed by its first item; a message between them parts two', () => {
    const one = item({ n: 1, createdAt: 110 });
    const two = item({ n: 2, createdAt: 120 });
    const three = item({ n: 3, createdAt: 400 });
    const placed = withWorkItems([msg('m1', 100, false), msg('m2', 300, false)], [one, two, three], 'bot-0000000a', 'w1');
    const grouped = groupWorkItems(placed);
    expect(grouped.map((i) => i.key)).toEqual(['m1', 'item:bot-0000000a:1', 'm2', 'item:bot-0000000a:3']);
    expect(grouped[1]).toMatchObject({ kind: 'items', items: [one, two] });
    // One added at its end keeps the list's key, and the input is left as it was.
    expect(groupWorkItems(placed.slice(0, 2))[1].key).toBe('item:bot-0000000a:1');
    expect(placed.filter((i) => i.kind === 'item')).toHaveLength(3);
  });
});

describe('chatWorkItems and withWorkItems', () => {
  it('every open item shows; a closed one only when added within the history read, oldest first', () => {
    const open = item({ n: 1, createdAt: 50 });
    const oldDone = item({ n: 2, status: 'done', createdAt: 80 });
    const newDone = item({ n: 3, status: 'cancelled', createdAt: 600 });
    const planned = item({ n: 4, status: 'planned', createdAt: 10 });
    expect(chatWorkItems([open, oldDone, newDone, planned], 500).map((i) => i.n)).toEqual([4, 1, 3]);
    expect(chatWorkItems([open, newDone], null).map((i) => i.n)).toEqual([1]);
  });

  it('the oldest time a timeline holds', () => {
    expect(oldestShown([{ kind: 'day', key: 'd', at: 400 }, msg('m1', 450, false)])).toBe(400);
    expect(oldestShown([{ kind: 'new', key: 'new' }])).toBeNull();
  });

  it('places a card at the time the bot added it, after the run it falls in, beside a workflow\'s', () => {
    const items = [msg('m1', 500, false), msg('m2', 900, false), msg('m3', 1_100, true), msg('m4', 3_000, false)];
    const placed = withWorkItems(items, [item({ n: 7, createdAt: 1_000 })], 'bot-0000000a', 'w1');
    expect(placed.map((i) => i.key)).toEqual(['m1', 'm2', 'm3', 'item:bot-0000000a:7', 'm4']);
    expect(withWorkItems([], [item()], 'bot-0000000a', 'w1').map((i) => i.kind)).toEqual(['day', 'item']);
    expect(withWorkItems(items, [], 'bot-0000000a', 'w1')).toEqual(items);
    // Placed after the workflows, it still sits by its own time.
    const flowed = withWorkflows(items, []);
    expect(withWorkItems(flowed, [item({ n: 2, createdAt: 600 })], 'bot-0000000a', 'w1').map((i) => i.key)).toEqual(['m1', 'item:bot-0000000a:2', 'm2', 'm3', 'm4']);
  });

  it('counts the items added since the chat opened, once each', () => {
    const counted = new Set<number>();
    expect(countNewItems([item({ n: 1, createdAt: 100 }), item({ n: 2, createdAt: 900 })], counted, 500)).toBe(1);
    expect(countNewItems([item({ n: 1, createdAt: 100 }), item({ n: 2, createdAt: 900 })], counted, 500)).toBe(0);
  });
});
