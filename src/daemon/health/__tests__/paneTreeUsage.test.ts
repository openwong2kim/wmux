import { describe, expect, it } from 'vitest';
import {
  attributePaneTrees,
  compareStart,
  parsePsTreeRows,
  selfAndAncestors,
  type AttributionDeps,
  type TreeRow,
} from '../paneTreeUsage';

const row = (pid: number, ppid: number, tty: string | null = 'ttys1', uid: number | null = 501): TreeRow => ({ pid, ppid, tty, uid });

/** Starts as "boot:<n>"; a pid missing from `starts` reads null. */
function deps(starts: Record<number, number>, memory: Record<number, number | null> = {}, extra: Partial<AttributionDeps> = {}): AttributionDeps {
  return {
    startOf: (pid) => (pid in starts ? `boot:${starts[pid]}` : null),
    memoryOf: (r) => (r.pid in memory ? memory[r.pid] : 100),
    protectedPids: new Set([0, 1]),
    ownUid: 501,
    ...extra,
  };
}

describe('attributePaneTrees', () => {
  it('sums a nested tree under the verified shell', () => {
    const rows = [row(10, 1), row(11, 10), row(12, 11), row(13, 12), row(99, 1, null)];
    const [tree] = attributePaneTrees(rows, [{ sessionId: 's', pid: 10, startKernel: 'boot:1' }],
      deps({ 10: 1, 11: 2, 12: 3, 13: 4 }, { 10: 1, 11: 10, 12: 100, 13: null }));
    expect(tree.pids).toEqual([10, 11, 12, 13]);
    expect(tree.usage).toEqual({ sessionId: 's', bytes: 111, count: 4, detached: 0, unread: 1 });
  });

  it('drops a child older than its parent, with its subtree (reused pid)', () => {
    const rows = [row(10, 1), row(11, 10), row(12, 11)];
    const [tree] = attributePaneTrees(rows, [{ sessionId: 's', pid: 10, startKernel: 'boot:5' }],
      deps({ 10: 5, 11: 2, 12: 6 }));
    expect(tree.pids).toEqual([10]);
  });

  it('gives no tree to a shell whose start no longer matches the stamp', () => {
    const rows = [row(10, 1), row(11, 10)];
    expect(attributePaneTrees(rows, [{ sessionId: 's', pid: 10, startKernel: 'boot:1' }], deps({ 10: 2, 11: 3 }))).toEqual([]);
  });

  it('shows a shell with no stamp, or an unreadable start, as unverified, each by its cause', () => {
    const [unstamped] = attributePaneTrees([row(10, 1)], [{ sessionId: 's', pid: 10 }], deps({ 10: 1 }));
    expect(unstamped.usage.unverifiedRoot).toBe('unstamped');
    const [unreadable] = attributePaneTrees([row(10, 1)], [{ sessionId: 's', pid: 10, startKernel: 'boot:1' }], deps({}));
    expect(unreadable.usage.unverifiedRoot).toBe('unreadable');
  });

  it('reads a detached process\'s uid when the row has none, and leaves out an unreadable or other one', () => {
    const rows = [row(10, 1, 't'), row(20, 1, 't', null), row(21, 1, 't', null), row(22, 1, 't', null)];
    const uids: Record<number, number | null> = { 20: 501, 21: 0, 22: null };
    const [tree] = attributePaneTrees(rows, [{ sessionId: 's', pid: 10, startKernel: 'boot:1' }],
      deps({ 10: 1, 20: 2, 21: 3, 22: 4 }, {}, { uidOf: (pid) => uids[pid] ?? null }));
    expect(tree.pids).toEqual([10, 20]);
  });

  it('attributes a re-parented process on the pane terminal started after the shell', () => {
    const rows = [
      row(10, 1, 'ttys1'),
      row(20, 1, 'ttys1'), // orphan of this pane
      row(21, 1, 'ttys1'), // older than the shell: an earlier pane's
      row(22, 1, 'ttys1', 0), // another user's
      row(23, 1, 'ttys2'), // another terminal
      row(24, 1, null), // setsid: no terminal
    ];
    const [tree] = attributePaneTrees(rows, [{ sessionId: 's', pid: 10, startKernel: 'boot:5' }],
      deps({ 10: 5, 20: 6, 21: 4, 22: 7, 23: 8, 24: 9 }));
    expect(tree.pids).toEqual([10, 20]);
    expect(tree.usage).toMatchObject({ count: 2, detached: 1 });
  });

  it('never attributes a protected pid, nor what is under it', () => {
    const rows = [row(10, 1), row(11, 10), row(12, 11)];
    const [tree] = attributePaneTrees(rows, [{ sessionId: 's', pid: 10, startKernel: 'boot:1' }],
      deps({ 10: 1, 11: 2, 12: 3 }, {}, { protectedPids: new Set([0, 1, 11]) }));
    expect(tree.pids).toEqual([10]);
  });

  it('gives a pid to one pane only and sorts largest first', () => {
    const rows = [row(10, 1, 'a'), row(11, 10, 'a'), row(30, 1, 'b'), row(31, 30, 'b')];
    const trees = attributePaneTrees(rows, [
      { sessionId: 'small', pid: 10, startKernel: 'boot:1' },
      { sessionId: 'big', pid: 30, startKernel: 'boot:1' },
    ], deps({ 10: 1, 11: 2, 30: 1, 31: 2 }, { 31: 5000 }));
    expect(trees.map((t) => t.usage.sessionId)).toEqual(['big', 'small']);
  });

  it('skips a pane whose shell is gone from the table', () => {
    expect(attributePaneTrees([row(11, 1)], [{ sessionId: 's', pid: 10 }], deps({}))).toEqual([]);
  });
});

describe('compareStart', () => {
  it('orders within one boot and refuses across boots or missing values', () => {
    expect(compareStart('b:1', 'b:2')).toBe(-1);
    expect(compareStart('b:2', 'b:2')).toBe(0);
    expect(compareStart('b:12345678901234567890', 'b:2')).toBe(1);
    expect(compareStart('a:1', 'b:2')).toBeNull();
    expect(compareStart(null, 'b:2')).toBeNull();
  });
});

describe('selfAndAncestors', () => {
  it('walks up to init and always holds 0 and 1', () => {
    const rows = [row(50, 40), row(40, 30), row(30, 1)];
    expect([...selfAndAncestors(rows, 50)].sort((a, b) => a - b)).toEqual([0, 1, 30, 40, 50]);
  });
});

describe('parsePsTreeRows', () => {
  it('reads pid, ppid, uid, terminal and KiB as bytes', () => {
    const out = '  10     1   501 ttys001   2048\n  11    10   501 ??          4\n  12    10     0 ?           1\nbad line\n';
    expect(parsePsTreeRows(out)).toEqual([
      { pid: 10, ppid: 1, uid: 501, tty: 'ttys001', rssBytes: 2048 * 1024 },
      { pid: 11, ppid: 10, uid: 501, tty: null, rssBytes: 4096 },
      { pid: 12, ppid: 10, uid: 0, tty: null, rssBytes: 1024 },
    ]);
  });
});
