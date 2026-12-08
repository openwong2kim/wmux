// The Inbox's pure parts: the bulk plan skips to-dos and splits notifications
// from main's marks; an A2A task snoozed until it changes comes back once its
// signature moves; picks that leave the list are dropped.
import { describe, expect, it } from 'vitest';
import { a2aEntries, a2aSig, inboxBulkPlan, notificationEntry, type InboxEntry } from '../inboxModel';
import { createInboxSelection } from '../inboxSelection';
import { INBOX_LIMITS, type InboxRow } from '../../../../shared/inbox';
import type { Task } from '../../../../shared/types';

const bot = (key: string, todo: boolean, read = false): InboxEntry => ({
  source: 'bot', key, todo, read, at: 1,
  row: { key, kind: todo ? 'card' : 'look', todo, at: 1, sig: 's', title: key, read, snoozed: false, target: { kind: 'look', botId: 'b', suggestionId: 'x' } } as InboxRow,
});

const task = (id: string, state: Task['status']['state'], ts: string, extra: Record<string, unknown> = {}): Task => ({
  kind: 'task', id, status: { state, timestamp: ts }, history: [], artifacts: [],
  metadata: { title: id, from: { workspaceId: 'a', name: 'a' }, to: { workspaceId: 'b', name: 'b' }, createdAt: ts, updatedAt: ts, ...extra },
});

describe('inboxBulkPlan', () => {
  it('skips to-dos and gone rows, splits notifications from bot keys', () => {
    const n = notificationEntry({ id: 'n1', workspaceId: 'w', type: 'info', title: 't', body: 'b', timestamp: 1, read: false });
    const entries = [bot('card:w:c1', true), bot('look:b:s1', false), n, { ...bot('look:b:s2', false), gone: true as const }];
    const picked = new Set(entries.map((e) => e.key));
    expect(inboxBulkPlan(entries, picked, 'archive')).toEqual({ notifIds: ['n1'], patches: [[{ key: 'look:b:s1', op: 'archive' }]] });
  });

  it('read leaves read rows alone; patches come in calls of at most PATCH_MAX', () => {
    const many = Array.from({ length: INBOX_LIMITS.PATCH_MAX + 3 }, (_, i) => bot(`look:b:s${i}`, false));
    const plan = inboxBulkPlan([...many, bot('look:b:r', false, true)], new Set([...many.map((e) => e.key), 'look:b:r']), 'read');
    expect(plan.patches.map((p) => p.length)).toEqual([INBOX_LIMITS.PATCH_MAX, 3]);
    expect(plan.patches.flat().some((p) => p.key === 'look:b:r')).toBe(false);
  });
});

describe('a2aEntries', () => {
  const ts = '2026-12-09T00:00:00.000Z';
  const none = () => false;
  it('lists input-required tasks as to-dos keyed a2a:, not remote ones or channel mentions', () => {
    const tasks = {
      t1: task('t1', 'input-required', ts),
      t2: task('t2', 'working', ts),
      t3: task('t3', 'input-required', ts, { remote: { v: 1 } }),
      t4: task('t4', 'input-required', ts),
    };
    const out = a2aEntries(tasks, {}, 0, (id) => id === 't4');
    expect(out.map((e) => [e.key, e.todo])).toEqual([['a2a:t1', true]]);
  });

  it('a snooze until it changes holds the sig and ends once the task changes', () => {
    const t = task('t1', 'input-required', ts);
    const marks = { 'a2a:t1': { at: 1, snoozeSig: a2aSig(t) } };
    expect(a2aEntries({ t1: t }, marks, 0, none)).toEqual([]);
    const moved = task('t1', 'input-required', '2026-12-09T01:00:00.000Z');
    expect(a2aEntries({ t1: moved }, marks, 0, none).map((e) => e.key)).toEqual(['a2a:t1']);
  });
});

describe('inbox selection', () => {
  it('a range runs over the pickable rows; a pick whose row leaves is dropped', () => {
    const sel = createInboxSelection();
    sel.setPickable(['a', 'b', 'c', 'd']);
    sel.toggle('a', false);
    sel.toggle('c', true);
    expect([...sel.keys()]).toEqual(['a', 'b', 'c']);
    sel.toggle('todo', false);
    expect(sel.keys().has('todo')).toBe(false);
    sel.setPickable(['a', 'd']);
    expect([...sel.keys()]).toEqual(['a']);
  });
});
