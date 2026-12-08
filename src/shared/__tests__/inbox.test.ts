// The inbox's pure rules: what a mark says, which patches apply (a to-do is
// never read or archived; an A2A key only snoozes), pruning, and the order
// that holds a row's group for the visit.
import { describe, expect, it } from 'vitest';
import {
  INBOX_LIMITS,
  NO_INBOX_RANKS,
  applyInboxPatch,
  inboxKey,
  inboxKeyKind,
  inboxMarkState,
  orderInboxRows,
  parseInboxPatches,
  pruneInboxMarks,
  type InboxMark,
} from '../inbox';

const NOW = 1_000_000_000;
const news = { todo: false, at: NOW - 10_000, sig: 's1' };
const todo = { todo: true, at: NOW - 10_000, sig: 'open:4' };

describe('inbox keys', () => {
  it('names its kind and refuses anything else', () => {
    expect(inboxKeyKind(inboxKey.card('ws-1', 'c-1'))).toBe('card');
    expect(inboxKeyKind(inboxKey.look('bot-1', 's-1'))).toBe('look');
    expect(inboxKeyKind(inboxKey.item('bot-1', 7))).toBe('item');
    expect(inboxKeyKind(inboxKey.a2a('t-1'))).toBe('a2a');
    expect(inboxKeyKind('notes:x')).toBeNull();
    expect(inboxKeyKind('card:has space')).toBeNull();
    expect(inboxKeyKind(`card:${'x'.repeat(INBOX_LIMITS.KEY_MAX)}`)).toBeNull();
  });
});

describe('inboxMarkState', () => {
  it('reads news against its time: a later change is unread again', () => {
    const mark: InboxMark = { at: NOW, read: NOW - 5_000 };
    expect(inboxMarkState(news, mark, NOW).read).toBe(true);
    expect(inboxMarkState({ ...news, at: NOW - 1_000 }, mark, NOW).read).toBe(false);
  });

  it('never reads or archives a to-do, but snoozes it', () => {
    const mark: InboxMark = { at: NOW, read: NOW, archived: NOW, snoozeUntil: NOW + 1 };
    expect(inboxMarkState(todo, mark, NOW)).toEqual({ read: false, archived: false, snoozed: true });
  });

  it('ends a snooze when its time passes or the item changes', () => {
    expect(inboxMarkState(news, { at: NOW, snoozeUntil: NOW }, NOW).snoozed).toBe(false);
    expect(inboxMarkState(news, { at: NOW, snoozeSig: 's1' }, NOW).snoozed).toBe(true);
    expect(inboxMarkState({ ...news, sig: 's2' }, { at: NOW, snoozeSig: 's1' }, NOW).snoozed).toBe(false);
  });
});

describe('applyInboxPatch', () => {
  const key = inboxKey.routine('ws-1', 'c-9');

  it('reads, archives and unarchives news', () => {
    // Against the item's observed time, so any later change reads as new.
    const read = applyInboxPatch({}, { key, op: 'read' }, news, NOW);
    expect(read).toMatchObject({ ok: true, marks: { [key]: { at: NOW, read: news.at } } });
    expect(inboxMarkState({ ...news, at: news.at + 1 }, read.ok ? read.marks[key] : undefined, NOW).read).toBe(false);
    const archived = applyInboxPatch({}, { key, op: 'archive' }, news, NOW);
    expect(archived.ok && archived.marks[key]).toMatchObject({ archived: news.at, read: news.at });
    const back = applyInboxPatch(archived.ok ? archived.marks : {}, { key, op: 'unarchive' }, news, NOW);
    expect(back.ok && back.marks[key]).toEqual({ at: NOW, read: news.at });
  });

  it('returns the same marks for a patch that changes nothing', () => {
    const marks = {};
    const r = applyInboxPatch(marks, { key, op: 'unsnooze' }, news, NOW);
    expect(r.ok && r.marks).toBe(marks);
  });

  it('drops a mark that says nothing any more', () => {
    const r = applyInboxPatch({ [key]: { at: 1, read: 1 } }, { key, op: 'unread' }, news, NOW);
    expect(r).toEqual({ ok: true, marks: {} });
  });

  it('refuses to read or archive a to-do, and an item not listed', () => {
    for (const op of ['read', 'unread', 'archive', 'unarchive'] as const) {
      expect(applyInboxPatch({}, { key: inboxKey.card('ws-1', 'c-1'), op }, todo, NOW)).toEqual({ ok: false, code: 'todo' });
    }
    expect(applyInboxPatch({}, { key, op: 'read' }, null, NOW)).toEqual({ ok: false, code: 'not_found' });
  });

  it('snoozes for a time within the cap, or until the item changes', () => {
    expect(applyInboxPatch({}, { key, op: 'snooze', until: NOW }, news, NOW)).toEqual({ ok: false, code: 'invalid_argument' });
    expect(applyInboxPatch({}, { key, op: 'snooze', until: NOW + INBOX_LIMITS.SNOOZE_MAX_MS + 1 }, news, NOW)).toEqual({ ok: false, code: 'invalid_argument' });
    const timed = applyInboxPatch({}, { key, op: 'snooze', until: NOW + 60_000 }, news, NOW);
    expect(timed.ok && timed.marks[key]).toEqual({ at: NOW, snoozeUntil: NOW + 60_000 });
    // A caller's sig is ignored for an item main lists: its own is kept.
    const change = applyInboxPatch(timed.ok ? timed.marks : {}, { key, op: 'snooze', sig: 'forged' }, news, NOW);
    expect(change.ok && change.marks[key]).toEqual({ at: NOW, snoozeSig: 's1' });
  });

  it('only snoozes an A2A task, with its signature', () => {
    const a = inboxKey.a2a('task-1');
    expect(applyInboxPatch({}, { key: a, op: 'archive' }, null, NOW)).toEqual({ ok: false, code: 'todo' });
    expect(applyInboxPatch({}, { key: a, op: 'snooze' }, null, NOW)).toEqual({ ok: false, code: 'invalid_argument' });
    const r = applyInboxPatch({}, { key: a, op: 'snooze', sig: 'input-required:3' }, null, NOW);
    expect(r.ok && r.marks[a]).toEqual({ at: NOW, snoozeSig: 'input-required:3' });
  });
});

describe('parseInboxPatches', () => {
  it('takes a list of known ops on inbox keys', () => {
    expect(parseInboxPatches({ patches: [{ key: 'look:b:s', op: 'read' }] })).toEqual({ ok: true, patches: [{ key: 'look:b:s', op: 'read' }] });
    for (const bad of [null, {}, { patches: [] }, { patches: [{ key: 'x:y', op: 'read' }] }, { patches: [{ key: 'look:b:s', op: 'delete' }] }, { patches: [{ key: 'look:b:s', op: 'snooze', until: 'soon' }] }]) {
      expect(parseInboxPatches(bad).ok).toBe(false);
    }
    expect(parseInboxPatches({ patches: Array.from({ length: INBOX_LIMITS.PATCH_MAX + 1 }, () => ({ key: 'look:b:s', op: 'read' })) }).ok).toBe(false);
  });
});

describe('pruneInboxMarks', () => {
  it('drops marks past the TTL and of items gone, keeps unknown kinds', () => {
    const marks: Record<string, InboxMark> = {
      'card:w:old': { at: NOW - INBOX_LIMITS.MARK_TTL_MS - 1, read: 1 },
      'card:w:gone': { at: NOW, read: 1 },
      'card:w:here': { at: NOW, read: 1 },
      'a2a:t': { at: NOW, snoozeSig: 'x' },
    };
    const next = pruneInboxMarks(marks, (k) => (k.startsWith('a2a:') ? undefined : k !== 'card:w:gone'), NOW);
    expect(Object.keys(next).sort()).toEqual(['a2a:t', 'card:w:here']);
  });

  it('keeps the newest MARKS_MAX and returns the same object when nothing drops', () => {
    const marks: Record<string, InboxMark> = {};
    for (let i = 0; i < INBOX_LIMITS.MARKS_MAX + 5; i++) marks[`look:b:${i}`] = { at: NOW - i, read: 1 };
    const next = pruneInboxMarks(marks, () => true, NOW);
    expect(Object.keys(next)).toHaveLength(INBOX_LIMITS.MARKS_MAX);
    expect(next['look:b:0']).toBeDefined();
    expect(next[`look:b:${INBOX_LIMITS.MARKS_MAX + 4}`]).toBeUndefined();
    expect(pruneInboxMarks(next, () => true, NOW)).toBe(next);
  });
});

describe('orderInboxRows', () => {
  const row = (key: string, at: number, todo: boolean, read: boolean) => ({ key, at, todo, read });

  it('puts to-dos and unread above read, newest first', () => {
    const { ordered } = orderInboxRows(NO_INBOX_RANKS, [row('a', 1, false, true), row('b', 2, false, true), row('c', 0, true, false), row('d', 3, false, false)]);
    expect(ordered.map((r) => r.key)).toEqual(['d', 'c', 'b', 'a']);
  });

  it('holds a row in its group for the visit until its time moves', () => {
    const first = orderInboxRows(NO_INBOX_RANKS, [row('a', 5, false, false), row('b', 9, false, true)]);
    expect(first.ordered.map((r) => r.key)).toEqual(['a', 'b']);
    // Reading `a` does not move it below `b` ...
    const read = orderInboxRows(first.ranks, [row('a', 5, false, true), row('b', 9, false, true)]);
    expect(read.ordered.map((r) => r.key)).toEqual(['a', 'b']);
    // ... until it changes.
    const moved = orderInboxRows(read.ranks, [row('a', 6, false, true), row('b', 9, false, true)]);
    expect(moved.ordered.map((r) => r.key)).toEqual(['b', 'a']);
  });
});
