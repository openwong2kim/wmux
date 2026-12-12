// A nested task's lineage on its ledger row (#3021): root, ancestors, depth
// and write scope live in main's dispatch record. They survive a write and a
// replay, a malformed one is dropped, and a row written before they existed
// reads as it always did.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskLedger } from '../TaskLedger';
import type { LedgerDispatch } from '../../../shared/ledger';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-ledger-lineage-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const NESTED: LedgerDispatch = {
  origin: { kind: 'pane' },
  root: 'ws-root',
  ancestors: ['ws-mid', 'ws-root'],
  depth: 2,
  files: ['src/a', 'docs/**'],
};

describe('TaskLedger — nested lineage on dispatch', () => {
  it('keeps root, ancestors, depth and files through register, a status write and a replay', async () => {
    const a = new TaskLedger({ dir });
    await a.register({ id: 'wtask-n1', taskWorkspaceId: 'ws-child', ownerWorkspaceId: 'ws-mid', title: 'nested', dispatch: NESTED });
    const res = await a.update({ id: 'wtask-n1', status: 'review_requested', actor: { kind: 'worker', workspaceId: 'ws-child' }, expectedRev: 1, summary: 'done' });
    expect(res.ok).toBe(true);
    expect(a.get('wtask-n1')?.dispatch).toEqual(NESTED);
    await a.flush();
    const b = new TaskLedger({ dir });
    expect(b.get('wtask-n1')?.dispatch).toEqual(NESTED);
    expect(b.get('wtask-n1')?.ownerWorkspaceId).toBe('ws-mid');
  });

  it('drops a malformed lineage field and keeps the rest of the dispatch', async () => {
    const a = new TaskLedger({ dir });
    const bad = {
      origin: { kind: 'pane' },
      preset: 'p',
      root: '',
      ancestors: ['a', 'b', 'c', 'd'],
      depth: 2,
      files: [42],
    } as unknown as LedgerDispatch;
    await a.register({ id: 'wtask-n2', taskWorkspaceId: 'ws-child', ownerWorkspaceId: 'ws-mid', title: 'bad', dispatch: bad });
    expect(a.get('wtask-n2')?.dispatch).toEqual({ origin: { kind: 'pane' }, preset: 'p', depth: 2 });
    await a.register({ id: 'wtask-n3', taskWorkspaceId: 'ws-c3', ownerWorkspaceId: 'ws-mid', title: 'bad depth', dispatch: { origin: { kind: 'pane' }, depth: 0 } });
    expect(a.get('wtask-n3')?.dispatch).toEqual({ origin: { kind: 'pane' } });
  });

  it('reads a row written before the fields existed as it always did', async () => {
    const old = {
      op: 'entry',
      entry: {
        schemaVersion: 1, id: 'wtask-old', taskWorkspaceId: 'ws-t', ownerWorkspaceId: 'ws-o', title: 'old',
        status: 'working', rev: 1, updatedAt: 1, updatedBy: { kind: 'system' }, dispatch: { origin: { kind: 'pane' }, preset: 'p' },
      },
    };
    fs.writeFileSync(path.join(dir, 'task-ledger.jsonl'), JSON.stringify(old) + '\n');
    const a = new TaskLedger({ dir });
    const row = a.get('wtask-old');
    expect(row?.dispatch).toEqual({ origin: { kind: 'pane' }, preset: 'p' });
    expect(row?.dispatch?.depth).toBeUndefined();
    const res = await a.update({ id: 'wtask-old', status: 'review_requested', actor: { kind: 'worker', workspaceId: 'ws-t' }, expectedRev: 1, summary: 'ok' });
    expect(res.ok).toBe(true);
  });
});
