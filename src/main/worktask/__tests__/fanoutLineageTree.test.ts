// Nested fan-out lineage (#3021 PR1): what a task's stamp records about its
// tree (root, depth, ancestors, the depth limit in force, its write scope),
// and the per-root live budget a nested start is booked against. None of it
// changes a depth-1 fan-out: a root caller's start is never checked against
// the budget, and the depth check still reads the walk.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FANOUT_LINEAGE_FILENAME, FanOutGuards, stampRemoteSpawnPane } from '../fanoutGuards';
import { FANOUT_SUBTREE_LIVE_BUDGET } from '../fanoutWorkerPolicy';
import { trackedTempDir } from '../../../test-utils/trackedTempDir';

const HOST = '0f6c1d2e-3a4b-4c5d-8e9f-000000000001';

function guards(opts: { depth?: number; open?: string[] | null; ledger?: (ws: string) => string | null; dir?: string } = {}): FanOutGuards {
  return new FanOutGuards({
    dir: opts.dir ?? trackedTempDir('wmux-fanout-tree-'),
    ledgerTaskOwner: opts.ledger ?? (() => null),
    depthSetting: () => opts.depth ?? 3,
    openWorkspaceIds: () => (opts.open === undefined ? [] : opts.open),
  });
}

describe('lineage stamp: root, depth, ancestors', () => {
  it('a task of a root workspace is depth 1 under that root', () => {
    const g = guards();
    g.markTask('ws-a', 'ws-root');
    expect(g.lineageFieldsOf('ws-a')).toMatchObject({ root: 'ws-root', depth: 1, ancestors: ['ws-root'] });
  });

  it('a task of a task carries the parent\'s root and one more level, nearest ancestor first', () => {
    const g = guards();
    g.markTask('ws-a', 'ws-root');
    g.markTask('ws-b', 'ws-a');
    g.markTask('ws-c', 'ws-b');
    expect(g.lineageFieldsOf('ws-b')).toMatchObject({ root: 'ws-root', depth: 2, ancestors: ['ws-a', 'ws-root'] });
    expect(g.lineageFieldsOf('ws-c')).toMatchObject({ root: 'ws-root', depth: 3, ancestors: ['ws-b', 'ws-a', 'ws-root'] });
  });

  it('keeps at most 3 ancestors, the root among them', () => {
    const g = guards();
    g.markTask('ws-a', 'ws-root');
    g.markTask('ws-b', 'ws-a');
    g.markTask('ws-c', 'ws-b');
    g.markTask('ws-d', 'ws-c');
    const d = g.lineageFieldsOf('ws-d');
    expect(d?.ancestors).toHaveLength(3);
    expect(d?.ancestors?.[0]).toBe('ws-c');
    expect(d?.ancestors).toContain('ws-root');
    expect(d?.root).toBe('ws-root');
  });

  it('an old depth-2 stamp with no fields gives its child depth 3 from the walk, and is not refused', () => {
    const dir = trackedTempDir('wmux-fanout-tree-');
    fs.writeFileSync(path.join(dir, FANOUT_LINEAGE_FILENAME), JSON.stringify({
      version: 1,
      tasks: { 'ws-a': { owner: 'ws-root', at: 1 }, 'ws-b': { owner: 'ws-a', at: 2 } },
    }));
    const g = guards({ dir });
    expect(g.lineageFieldsOf('ws-b')).toEqual({});
    expect(g.fanoutOwnerOf('ws-b')).toBe('ws-a');
    g.markTask('ws-c', 'ws-b');
    expect(g.lineageFieldsOf('ws-c')).toMatchObject({ root: 'ws-root', depth: 3 });
  });

  it('takes the stored depth when the walk is shorter (an ancestor dropped from the store)', () => {
    const dir = trackedTempDir('wmux-fanout-tree-');
    // ws-b's own stamp says depth 2 under ws-root, but ws-a is gone from the store.
    fs.writeFileSync(path.join(dir, FANOUT_LINEAGE_FILENAME), JSON.stringify({
      version: 1,
      tasks: { 'ws-b': { owner: 'ws-a', at: 2, root: 'ws-root', depth: 2, ancestors: ['ws-a', 'ws-root'], maxDepth: 3 } },
    }));
    const g = guards({ dir });
    g.markTask('ws-c', 'ws-b');
    expect(g.lineageFieldsOf('ws-c')).toMatchObject({ root: 'ws-root', depth: 3, ancestors: ['ws-b', 'ws-a', 'ws-root'], maxDepth: 3 });
    expect(g.lineageRootOf('ws-c')).toBe('ws-root');
  });

  it('a cycle still refuses where the walk reads it, and the stamp is still written without tree fields', () => {
    const g = guards({ ledger: (ws) => (ws === 'ws-x' ? 'ws-y' : ws === 'ws-y' ? 'ws-x' : null) });
    g.markTask('ws-t', 'ws-x');
    expect(g.fanoutOwnerOf('ws-t')).toBe('ws-x');
    expect(g.lineageFieldsOf('ws-t')?.root).toBeUndefined();
    expect(() => g.lineageRootOf('ws-t')).toThrow(/loops/);
  });

  it('an unreadable store still refuses', () => {
    const dir = trackedTempDir('wmux-fanout-tree-');
    fs.writeFileSync(path.join(dir, FANOUT_LINEAGE_FILENAME), 'garbage');
    const g = guards({ dir });
    expect(() => g.fanoutOwnerOf('ws-a')).toThrow(/unreadable/);
    expect(() => g.lineageRootOf('ws-a')).toThrow(/unreadable/);
  });

  it('a remote-spawn owner is never the root: the last local workspace is', () => {
    const g = guards();
    stampRemoteSpawnPane({ remoteSpawnOf: HOST, workspaceId: 'ws-r' }, g);
    const r = g.lineageFieldsOf('ws-r');
    expect(r).toMatchObject({ depth: 1, ancestors: [] });
    expect(r?.root).toBeUndefined();
    g.markTask('ws-child', 'ws-r');
    expect(g.lineageFieldsOf('ws-child')).toMatchObject({ root: 'ws-r', depth: 2, ancestors: ['ws-r'] });
    expect(g.lineageRootOf('ws-r')).toBe('ws-r');
  });

  it('survives a restart (a fresh instance over the same store)', () => {
    const dir = trackedTempDir('wmux-fanout-tree-');
    const g = guards({ dir });
    g.markTask('ws-a', 'ws-root');
    g.markTask('ws-b', 'ws-a');
    g.recordTaskScope('ws-b', ['src/a']);
    expect(guards({ dir }).lineageFieldsOf('ws-b')).toEqual({ root: 'ws-root', depth: 2, ancestors: ['ws-a', 'ws-root'], maxDepth: 3, files: ['src/a'] });
  });
});

describe('lineage stamp: the depth limit in force for the tree', () => {
  it('is taken from the setting at the root\'s fan-out and copied down, so raising the setting later does not deepen the tree', () => {
    let setting = 2;
    const g = new FanOutGuards({ dir: trackedTempDir('wmux-fanout-tree-'), ledgerTaskOwner: () => null, depthSetting: () => setting });
    g.markTask('ws-a', 'ws-root');
    setting = 3;
    g.markTask('ws-b', 'ws-a');
    expect(g.lineageFieldsOf('ws-a')?.maxDepth).toBe(2);
    expect(g.lineageFieldsOf('ws-b')?.maxDepth).toBe(2);
    // A new tree under the root takes the setting now.
    g.markTask('ws-a2', 'ws-root');
    expect(g.lineageFieldsOf('ws-a2')?.maxDepth).toBe(3);
  });

  it('a re-mark by the same owner keeps the recorded fields', () => {
    let setting = 2;
    const g = new FanOutGuards({ dir: trackedTempDir('wmux-fanout-tree-'), ledgerTaskOwner: () => null, depthSetting: () => setting });
    g.markTask('ws-a', 'ws-root');
    setting = 3;
    g.markTask('ws-a', 'ws-root', { kind: 'pane', paneId: 'p1' }, { taskId: 't-1', gen: 1 });
    expect(g.lineageFieldsOf('ws-a')).toMatchObject({ root: 'ws-root', depth: 1, maxDepth: 2 });
  });
});

describe('lineage stamp: write scope', () => {
  it('records a task\'s scope, and a task given none inherits its owner\'s', () => {
    const g = guards();
    g.markTask('ws-a', 'ws-root');
    g.recordTaskScope('ws-a', ['src']);
    g.markTask('ws-b', 'ws-a');
    g.recordTaskScope('ws-b', []);
    g.markTask('ws-c', 'ws-a');
    g.recordTaskScope('ws-c', ['src/c']);
    expect(g.lineageFieldsOf('ws-a')?.files).toEqual(['src']);
    expect(g.lineageFieldsOf('ws-b')?.files).toEqual(['src']);
    expect(g.lineageFieldsOf('ws-c')?.files).toEqual(['src/c']);
  });

  it('a task of a root with no scope records none', () => {
    const g = guards();
    g.markTask('ws-a', 'ws-root');
    g.recordTaskScope('ws-a', []);
    expect(g.lineageFieldsOf('ws-a')?.files).toBeUndefined();
  });

  it('copies a caller\'s tree fields onto a workspace it created', () => {
    let setting = 2;
    const g = new FanOutGuards({ dir: trackedTempDir('wmux-fanout-tree-'), ledgerTaskOwner: () => null, depthSetting: () => setting });
    g.markTask('ws-a', 'ws-root');
    g.recordTaskScope('ws-a', ['src']);
    setting = 3;
    g.markTask('ws-new', 'ws-root');
    g.copyLineageFields('ws-new', 'ws-a');
    expect(g.lineageFieldsOf('ws-new')).toEqual({ root: 'ws-root', depth: 1, ancestors: ['ws-root'], maxDepth: 2, files: ['src'] });
  });
});

describe('per-root subtree live budget', () => {
  it('is 16 by default', () => {
    expect(FANOUT_SUBTREE_LIVE_BUDGET).toBe(16);
  });

  it('books a nested start against its root, and refuses past the budget with no caps set', () => {
    const g = guards();
    expect(g.reserve('ws-a::k1', 8, { ownerWorkspaceId: 'ws-a', root: 'ws-root' })).toEqual({ ok: true });
    expect(g.reserve('ws-a::k2', 8, { ownerWorkspaceId: 'ws-a', root: 'ws-root' })).toEqual({ ok: true });
    const over = g.reserve('ws-b::k3', 1, { ownerWorkspaceId: 'ws-b', root: 'ws-root' });
    expect(over.ok).toBe(false);
    expect(over.ok ? '' : over.message).toMatch(/the tree under ws-root has 16 of 16 tasks running/);
    // Another root's tree has its own budget.
    expect(g.reserve('ws-z::k', 1, { ownerWorkspaceId: 'ws-z', root: 'ws-other' })).toEqual({ ok: true });
    expect(g.reservedTasks().filter((u) => u.root === 'ws-root')).toHaveLength(16);
  });

  it('two siblings booked in the same tick cannot both pass', () => {
    const g = guards();
    expect(g.reserve('ws-a::k', 10, { ownerWorkspaceId: 'ws-a', root: 'ws-root' }).ok).toBe(true);
    expect(g.reserve('ws-b::k', 10, { ownerWorkspaceId: 'ws-b', root: 'ws-root' }).ok).toBe(false);
  });

  it('counts the open nested task workspaces of the tree (two or more levels down)', () => {
    const open = ['ws-mid', ...Array.from({ length: 16 }, (_, i) => `ws-t${i}`)];
    const g = guards({ open });
    g.markTask('ws-mid', 'ws-root');
    for (const ws of open.slice(1)) g.markTask(ws, 'ws-mid');
    const r = g.reserve('ws-mid::k', 1, { ownerWorkspaceId: 'ws-mid', root: 'ws-root' });
    expect(r.ok ? '' : r.message).toMatch(/16 of 16/);
  });

  it('never counts, checks or refuses a root caller\'s start or its depth-1 tasks', () => {
    const open = Array.from({ length: 16 }, (_, i) => `ws-t${i}`);
    const g = guards({ open });
    for (const ws of open) g.markTask(ws, 'ws-root');
    expect(g.reserve('ws-root::k', 8, { ownerWorkspaceId: 'ws-root' })).toEqual({ ok: true });
    expect(g.reserve('ws-root::k2', 8, { ownerWorkspaceId: 'ws-root' })).toEqual({ ok: true });
    expect(g.reservedTasks().every((u) => u.root === undefined)).toBe(true);
    // 16 open depth-1 tasks and 16 booked root tasks leave the whole budget to a nested start.
    expect(g.reserve('ws-t0::k', 16, { ownerWorkspaceId: 'ws-t0', root: 'ws-root' })).toEqual({ ok: true });
  });
});
