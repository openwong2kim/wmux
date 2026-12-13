// @wmux-lane unit
import { describe, expect, it } from 'vitest';
import { openOwnTaskCount } from '../openOwnTaskCount';

// ws-a started ws-b, which started ws-c; ws-d is detached from ws-a.
const inputs = {
  workspaceIds: ['root', 'ws-a', 'ws-b', 'ws-c', 'ws-d'],
  missionByPaneGroup: { 'ws-d': { owner: { verifiedWorkspaceId: 'ws-a' }, detachedAt: 1 } } as never,
  fanoutLineage: { 'ws-a': 'root', 'ws-b': 'ws-a', 'ws-c': 'ws-b' },
  fanoutSpawnOwner: {},
};

describe('openOwnTaskCount', () => {
  it('counts the open tasks below the ones closing, at any depth, not counting those closing too', () => {
    expect(openOwnTaskCount(inputs, ['ws-a'])).toBe(2);
    expect(openOwnTaskCount(inputs, ['ws-a', 'ws-b'])).toBe(1);
    expect(openOwnTaskCount(inputs, ['ws-c'])).toBe(0);
  });
});
