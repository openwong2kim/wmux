// Applying a task's hunks from the diff panel is refused for a task another
// fan-out task started (#3021): its work belongs on that task's branch.
import { describe, expect, it } from 'vitest';
import { nestedApplyRefusal } from '../diff.handler';

const rows: Record<string, { ownerWorkspaceId: string; dispatch?: { depth?: number } }> = {
  'wtask-top': { ownerWorkspaceId: 'ws-root' },
  'wtask-child': { ownerWorkspaceId: 'ws-mid' },
  'wtask-recorded': { ownerWorkspaceId: 'ws-gone', dispatch: { depth: 2 } },
};
const owners: Record<string, string> = { 'ws-mid': 'ws-root' };
const rowOf = (id: string) => rows[id] ?? null;
const ownerOf = (ws: string) => owners[ws] ?? null;

describe('nestedApplyRefusal', () => {
  it('a task of a workspace no task started is applied as before', () => {
    expect(nestedApplyRefusal('wtask-top', rowOf, ownerOf)).toBeNull();
    expect(nestedApplyRefusal('wtask-unknown', rowOf, ownerOf)).toBeNull();
    expect(nestedApplyRefusal(undefined, rowOf, ownerOf)).toBeNull();
  });

  it('a task whose owner is itself a fan-out task, or whose row records depth 2, is refused', () => {
    expect(nestedApplyRefusal('wtask-child', rowOf, ownerOf)).toMatchObject({ ok: false, code: 'apply', error: expect.stringMatching(/started by another fan-out task/) });
    expect(nestedApplyRefusal('wtask-recorded', rowOf, ownerOf)).toMatchObject({ ok: false, code: 'apply' });
  });

  it('refuses when the lineage cannot be read', () => {
    const broken = () => { throw new Error('store unreadable'); };
    expect(nestedApplyRefusal('wtask-child', rowOf, broken)).toMatchObject({ ok: false, error: expect.stringMatching(/store unreadable/) });
  });
});
