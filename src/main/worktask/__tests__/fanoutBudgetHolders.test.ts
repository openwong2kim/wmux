// The per-root live budget counts a booked task once: while it spawns, its
// booking stays until it settles, and once its workspace holds a slot that
// workspace is what counts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveHolders } from '../../factory/workerHolders';

let live: LiveHolders | null = null;
vi.mock('../../factory/workerHolders', async (orig) => ({
  ...(await orig<typeof import('../../factory/workerHolders')>()),
  liveHolders: () => live,
}));

import { FanOutGuards, setFanOutGuardsForTests } from '../fanoutGuards';
import { trackedTempDir } from '../../../test-utils/trackedTempDir';

afterEach(() => {
  setFanOutGuardsForTests(null);
  live = null;
});

describe('per-root live budget with live holders', () => {
  it('a booked task whose workspace already holds a slot is counted once', () => {
    const g = new FanOutGuards({ dir: trackedTempDir('wmux-fanout-budget-'), ledgerTaskOwner: () => null, depthSetting: () => 3, openWorkspaceIds: () => [] });
    setFanOutGuardsForTests(g);
    g.markTask('ws-mid', 'ws-root');
    // Eight nested tasks booked and spawning; the first one has its workspace now.
    expect(g.reserve('ws-mid::k1', 8, { ownerWorkspaceId: 'ws-mid', root: 'ws-root' })).toEqual({ ok: true });
    g.commitStart('ws-mid::k1');
    g.bindTask('ws-mid::k1', 'wtask-1');
    g.markTask('ws-t1', 'ws-mid');
    live = {
      workspacesKnown: true,
      holders: [{ taskId: 'wtask-1', origin: 'owner', ownerWorkspaceId: 'ws-mid', workspaceId: 'ws-t1', state: 'working', reserved: false, why: 'agent' } as never],
    };
    // 8 charges, not 9: a sibling's 8 still fit the budget of 16.
    expect(g.reserve('ws-mid::k2', 8, { ownerWorkspaceId: 'ws-mid', root: 'ws-root' })).toEqual({ ok: true });
  });
});
