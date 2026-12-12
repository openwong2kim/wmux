// A fan-out started from the dialog follows the same depth rule as an
// agent's (#3021): from a task workspace it is refused while fan-out tasks
// are held to one level, and nothing is started or written to the audit log.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { guiFanOutDepthRefusal, startGuiFanOut } from '../fanout.handler';
import { FanOutGuards, setFanOutGuardsForTests } from '../../../worktask/fanoutGuards';
import type { FanOutRequest, FanOutService } from '../../../worktask/FanOutService';
import { trackedTempDir } from '../../../../test-utils/trackedTempDir';

afterEach(() => setFanOutGuardsForTests(null));

const guardsWithTask = (treeLimit = 1): FanOutGuards => {
  const g = new FanOutGuards({ dir: trackedTempDir('wmux-fanout-gui-depth-'), countLiveTasks: () => 0, ledgerTaskOwner: () => null, depthSetting: () => treeLimit });
  g.markTask('ws-task', 'ws-root');
  return g;
};

const request = (workspaceId: string): FanOutRequest => ({
  idempotencyKey: `gui-depth-${workspaceId}`, prompt: 'p', titles: ['a'], repoPath: '/repo', agentCmd: 'claude', verifiedWorkspaceId: workspaceId,
}) as FanOutRequest;

describe('a fan-out from the dialog and the depth rule', () => {
  it('from a task workspace: refused with a plain reason, nothing started', async () => {
    setFanOutGuardsForTests(guardsWithTask());
    const start = vi.fn(async () => ({ ok: true, tasks: [] }));
    const res = await startGuiFanOut({ start } as unknown as FanOutService, request('ws-task'));
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/This workspace is a fan-out task\. A fan-out task cannot start a fan-out of its own yet/);
    expect(start).not.toHaveBeenCalled();
  });

  it('from a workspace no task started: started as before', async () => {
    setFanOutGuardsForTests(guardsWithTask());
    const start = vi.fn(async () => ({ ok: true, tasks: [] }));
    const res = await startGuiFanOut({ start } as unknown as FanOutService, request('ws-root'));
    expect(res).toEqual({ ok: true, tasks: [] });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('follows the depth limit once it is above one, and refuses when the lineage cannot be read', () => {
    // A tree started while the setting was 3 records that limit.
    const g = guardsWithTask(3);
    expect(guiFanOutDepthRefusal('ws-task', g, 1)).toMatch(/cannot start a fan-out of its own yet/);
    // Above one, the task's own agent starts its tasks; the dialog does not.
    expect(guiFanOutDepthRefusal('ws-task', g, 2)).toMatch(/Its agent can start tasks of its own/);
    expect(guiFanOutDepthRefusal('ws-root', g, 1)).toBeNull();
    const broken = { fanoutOwnerOf: () => { throw new Error('store unreadable'); }, lineageFieldsOf: () => null, lineageRootOf: () => '' };
    expect(guiFanOutDepthRefusal('ws-task', broken, 1)).toMatch(/could not check .* \(store unreadable\)/);
  });
});
