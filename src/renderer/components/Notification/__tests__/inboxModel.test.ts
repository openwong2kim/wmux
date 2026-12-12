// The Inbox's pure parts: the bulk plan skips to-dos and splits notifications
// from main's marks; an A2A task snoozed until it changes comes back once its
// signature moves; picks that leave the list are dropped.
import { describe, expect, it } from 'vitest';
import { a2aEntries, a2aSig, groupInbox, inboxBulkPlan, inboxSnoozable, inboxSnoozePatch, notificationEntry, supervisorEntries, untrustedLine, type InboxEntry } from '../inboxModel';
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
    expect(inboxBulkPlan(entries, picked, 'archive')).toEqual({ notifIds: ['n1'], supervisorIds: [], patches: [[{ key: 'look:b:s1', op: 'archive' }]] });
  });

  it('takes supervisor records by id, never as a mark patch for main', () => {
    const [sup] = supervisorEntries([{ id: 'rpc-1', supervisorWorkspaceId: 'w', supervisorName: 'P', reason: 'r', count: 1, byWorkspace: [], at: 1, read: false }]);
    expect(inboxBulkPlan([sup], new Set([sup.key]), 'read')).toEqual({ notifIds: [], supervisorIds: ['rpc-1'], patches: [] });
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
    expect(a2aEntries({ t1: t }, marks, 0, none).map((e) => e.snoozed)).toEqual([true]);
    const moved = task('t1', 'input-required', '2026-12-09T01:00:00.000Z');
    expect(a2aEntries({ t1: moved }, marks, 0, none).map((e) => [e.key, e.snoozed])).toEqual([['a2a:t1', undefined]]);
  });
});

describe('snooze', () => {
  const ts = '2026-12-09T00:00:00.000Z';
  const none = () => false;
  it('a snoozed row, to-do or news, sits only in the Snoozed group', () => {
    const rows = [bot('t', true, false), bot('n', false, false), { ...bot('zt', true, false), snoozed: true as const }, { ...bot('zn', false, true), snoozed: true as const }];
    const g = groupInbox(rows, null);
    expect(g.todos.map((e) => e.key)).toEqual(['t']);
    expect(g.news.map((e) => e.key)).toEqual(['n']);
    expect(g.snoozed.map((e) => e.key)).toEqual(['zt', 'zn']);
  });
  it('a bot row or a task can be snoozed, a notification cannot; until it changes, a task carries its sig', () => {
    expect(inboxSnoozable(bot('b', true, false))).toBe(true);
    expect(inboxSnoozable(notificationEntry({ id: 'x', title: 'x', body: '', timestamp: 1, read: false } as never))).toBe(false);
    const a = a2aEntries({ t1: task('t1', 'input-required', ts) }, {}, 0, none)[0];
    expect(inboxSnoozePatch(a, null)).toEqual({ key: 'a2a:t1', op: 'snooze', sig: a2aSig(task('t1', 'input-required', ts)) });
    expect(inboxSnoozePatch(a, 99)).toEqual({ key: 'a2a:t1', op: 'snooze', until: 99 });
    expect(inboxSnoozePatch(bot('b', false, false), null)).toEqual({ key: 'b', op: 'snooze' });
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

describe('supervisor records', () => {
  it('are news keyed supervisor:, and cannot be snoozed', () => {
    const [e] = supervisorEntries([{ id: 'rpc-1', supervisorWorkspaceId: 'w', supervisorName: 'P', reason: 'r', count: 1, byWorkspace: [], at: 5, read: true }]);
    expect([e.key, e.todo, e.read, e.at]).toEqual(['supervisor:rpc-1', false, true, 5]);
    expect(inboxSnoozable(e)).toBe(false);
  });
});

describe('untrustedLine', () => {
  it('collapses newlines and tabs, and keeps markup as plain characters', () => {
    expect(untrustedLine('  a\n\tb  [x](https://e.example) **c** ')).toBe('a b [x](https://e.example) **c**');
  });

  it('cuts at the cap by code point, with an ellipsis', () => {
    expect(untrustedLine('x'.repeat(200))).toHaveLength(200);
    const cut = untrustedLine('😀'.repeat(250));
    expect(Array.from(cut)).toHaveLength(200);
    expect(cut.endsWith('…')).toBe(true);
    expect(untrustedLine('abcdef', 4)).toBe('abc…');
  });
});
