import { describe, expect, it } from 'vitest';
import { WORK_ITEM_LIMITS, type WorkItemStatus, type WorkItemView } from '../../../../shared/botWorkItem';
import type { InboxRow } from '../../../../shared/inbox';
import { groupWorkItems, itemConnectorCalls, itemPaneWaits, paneWaitOf, shownWorkRows, staleCancelBatch, workSnoozeState, workIdleDays } from '../botWorkModel';

const item = (n: number, status: WorkItemStatus, over: Partial<WorkItemView> = {}): WorkItemView => ({
  n, title: `item ${n}`, status, revision: n + 10, links: [], createdAt: 1, updatedAt: 100 + n, events: [], stale: false, ...over,
});

const row = (botId: string, n: number, snoozed: boolean): InboxRow => ({
  key: `item:${botId}:${n}`, kind: 'item', todo: false, at: 1, sig: 'waiting:1', title: 't', botId, workspaceId: 'w1',
  target: { kind: 'item', botId, n }, read: false, snoozed,
});

describe('groupWorkItems', () => {
  it('orders the groups and puts each item in one: closed, then snoozed, then stale, then by status', () => {
    const items = [
      item(1, 'planned'), item(2, 'working'), item(3, 'waiting'), item(4, 'needs_you'),
      item(5, 'done'), item(6, 'cancelled'),
      item(7, 'working', { stale: true }),
      item(8, 'waiting', { stale: true }),
      item(9, 'done', { stale: true }),
    ];
    const groups = groupWorkItems(items, new Set([8, 9]));
    expect(groups.map((g) => [g.key, g.items.map((i) => i.n)])).toEqual([
      ['needs_you', [4]],
      ['working', [2]],
      ['waiting', [3]],
      ['planned', [1]],
      ['snoozed', [8]],
      ['stale', [7]],
      ['closed', [9, 6, 5]],
    ]);
  });

  it('leaves out empty groups and sorts newest first, Closed by when it closed', () => {
    const groups = groupWorkItems([
      item(1, 'working', { updatedAt: 500 }), item(2, 'working', { updatedAt: 900 }),
      item(3, 'done', { updatedAt: 1, closedAt: 50 }), item(4, 'cancelled', { updatedAt: 2, closedAt: 70 }),
    ], new Set());
    expect(groups.map((g) => g.key)).toEqual(['working', 'closed']);
    expect(groups[0].items.map((i) => i.n)).toEqual([2, 1]);
    expect(groups[1].items.map((i) => i.n)).toEqual([4, 3]);
  });
});

describe('shownWorkRows', () => {
  const seven = Array.from({ length: 7 }, (_, i) => item(i + 1, 'working'));
  it('shows five, then counts the rest', () => {
    const { rows, more } = shownWorkRows(seven, false);
    expect(rows).toHaveLength(5);
    expect(more).toBe(2);
  });
  it('shows all once expanded, and five or fewer as they are', () => {
    expect(shownWorkRows(seven, true)).toEqual({ rows: seven, more: 0 });
    expect(shownWorkRows(seven.slice(0, 5), false).more).toBe(0);
  });
});

describe('workSnoozeState', () => {
  it('reads this bot\'s item rows only', () => {
    const s = workSnoozeState([
      row('bot-0000000a', 1, false), row('bot-0000000a', 2, true), row('bot-0000000b', 3, true),
      { ...row('bot-0000000a', 9, true), key: 'look:bot-0000000a:x', kind: 'look', target: { kind: 'look', botId: 'bot-0000000a', suggestionId: 'x' } },
    ], 'bot-0000000a');
    expect([...s.listed].sort()).toEqual([1, 2]);
    expect([...s.snoozed]).toEqual([2]);
  });
});

describe('stale helpers', () => {
  it('a stale row says how many days it sat, at least five, fifteen for planned', () => {
    const DAY = 86_400_000;
    const now = 100 * DAY;
    // How long it has sat, in whole days, not the threshold.
    expect(workIdleDays({ status: 'working', updatedAt: now - 8 * DAY - 1000 }, now)).toBe(8);
    expect(workIdleDays({ status: 'planned', updatedAt: now - 20 * DAY }, now)).toBe(20);
    // Never below the days that made it stale.
    expect(workIdleDays({ status: 'working', updatedAt: now - 5 * DAY + 1000 }, now)).toBe(5);
    expect(workIdleDays({ status: 'planned', updatedAt: now - 15 * DAY }, now)).toBe(15);
  });
  it('a bulk cancel names each item at its revision, at most the bulk limit', () => {
    expect(staleCancelBatch([item(1, 'working'), item(2, 'planned')])).toEqual([{ n: 1, expectedRevision: 11 }, { n: 2, expectedRevision: 12 }]);
    const many = Array.from({ length: WORK_ITEM_LIMITS.bulk + 3 }, (_, i) => item(i + 1, 'working'));
    expect(staleCancelBatch(many)).toHaveLength(WORK_ITEM_LIMITS.bulk);
  });
});

describe('a worker held at its pane', () => {
  const limit = (ptyId: string, resetsAt?: number) => ({ ptyId, provider: 'claude', detectedAt: 1, source: 'hook', ...(resetsAt ? { resetsAt } : {}) }) as never;
  const task = (taskId: string, stage: string, taskWorkspaceId: string) => ({ taskId, stage, taskWorkspaceId, ownerWorkspaceId: 'w', botId: 'b', title: 't', status: 'in_progress' }) as never;

  it('a usage limit wins over a provider wait; none is null', () => {
    expect(paneWaitOf(['p1', 'p2'], { p2: limit('p2', 99) }, { p1: {} as never })).toEqual({ kind: 'limit', resetsAt: 99 });
    expect(paneWaitOf(['p1'], {}, { p1: {} as never })).toEqual({ kind: 'provider' });
    expect(paneWaitOf(['p1'], {}, {})).toBeNull();
  });

  it("an open item whose live task's worker pane is held reads as Waiting; others keep their group", () => {
    const linked = (n: number, status: 'working' | 'planned' | 'waiting' | 'done', taskId: string) => ({ ...item(n, status), links: [{ kind: 'task' as const, id: taskId }] });
    const items = [linked(1, 'working', 't1'), linked(2, 'planned', 't2'), linked(3, 'working', 't3'), linked(4, 'done', 't1'), linked(5, 'waiting', 't1')];
    const tasks = [task('t1', 'working', 'wsA'), task('t2', 'needs_input', 'wsB'), task('t3', 'coded', 'wsA')];
    const panes: Record<string, string[]> = { wsA: ['pA'], wsB: ['pB'] };
    const held = itemPaneWaits(items, tasks, (ws) => panes[ws] ?? [], { pA: limit('pA', 50) }, { pB: {} as never });
    // A coded task's worker is done; closed and already-waiting items keep theirs.
    expect([...held.entries()]).toEqual([[1, { kind: 'limit', resetsAt: 50 }], [2, { kind: 'provider' }]]);
    const groups = groupWorkItems(items, new Set(), held);
    expect(groups.find((g) => g.key === 'waiting')?.items.map((i) => i.n).sort()).toEqual([1, 2, 5]);
    expect(groups.find((g) => g.key === 'working')?.items.map((i) => i.n)).toEqual([3]);
  });

  it('a usage limit on any linked task wins over a provider wait on an earlier one', () => {
    const both = { ...item(1, 'working'), links: [{ kind: 'task' as const, id: 'tP' }, { kind: 'task' as const, id: 'tL' }] };
    const tasks = [task('tP', 'working', 'wsP'), task('tL', 'working', 'wsL')];
    const held = itemPaneWaits([both], tasks, (ws) => (ws === 'wsP' ? ['pP'] : ['pL']), { pL: limit('pL') }, { pP: {} as never });
    expect(held.get(1)).toEqual({ kind: 'limit' });
  });
});

describe("a work item's connector calls", () => {
  it("collects its live linked tasks' capped connection counts", () => {
    const calls = [{ name: 'image-gen', calls: 20, limit: 20, reached: true as const }];
    const tasks = [{ taskId: 't1', connectorCalls: calls }, { taskId: 't2' }] as never;
    expect(itemConnectorCalls({ ...item(1, 'working'), links: [{ kind: 'task', id: 't1' }] }, tasks)).toEqual(calls);
    expect(itemConnectorCalls({ ...item(2, 'working'), links: [{ kind: 'task', id: 't2' }] }, tasks)).toBeUndefined();
    expect(itemConnectorCalls({ ...item(3, 'working'), links: [{ kind: 'task', id: 't1', gone: true }] }, tasks)).toBeUndefined();
  });
});
