import { describe, it, expect } from 'vitest';
import type { FleetPane, FleetRow } from '../../../stores/selectors/fleet';
import { orderByCacheWarmth, promptCacheTtlMs, promptCacheWarmUntil } from '../promptCacheWarmth';

const NOW = 1_000_000_000;
const MIN = 60_000;

function row(id: string, status: FleetPane['agentStatus'], extra: Partial<FleetPane> = {}): FleetRow {
  return {
    pane: { workspaceId: 'ws', workspaceName: 'ws', paneId: id, surfaceId: id, ptyId: id, agentStatus: status,
      title: id, surfaceType: 'terminal', isActivePane: true, unverifiable: false, ...extra },
    section: 'needsYou',
    detailKey: 'fleet.needsYourInput',
  };
}

describe('orderByCacheWarmth', () => {
  it('puts warm rows first by soonest cool-down, then cold and unknown rows in their incoming order', () => {
    const rows = ['cold', 'unknownA', 'warmLate', 'warmSoon', 'unknownB', 'warmTie'];
    const until: Record<string, number | undefined> = {
      cold: NOW - MIN, warmLate: NOW + 4 * MIN, warmSoon: NOW + MIN, warmTie: NOW + 4 * MIN,
    };
    expect(orderByCacheWarmth(rows, (r) => until[r], NOW))
      .toEqual(['warmSoon', 'warmLate', 'warmTie', 'cold', 'unknownA', 'unknownB']);
  });

  it('keeps the incoming order when nothing is warm', () => {
    const rows = ['a', 'b', 'c'];
    expect(orderByCacheWarmth(rows, (r) => (r === 'b' ? NOW : undefined), NOW)).toEqual(rows);
  });
});

describe('promptCacheWarmUntil', () => {
  const claude = promptCacheTtlMs('claude', {});

  it('starts at the newer of the turn end and the last activity, for a row waiting on a person', () => {
    expect(claude).toBe(5 * MIN);
    expect(promptCacheWarmUntil(row('a', 'waiting'), { turnEndAt: NOW, activityAt: NOW - MIN }, claude)).toBe(NOW + 5 * MIN);
    // A turn-end stamp left over from an earlier turn does not make a fresh question cold.
    expect(promptCacheWarmUntil(row('c', 'awaiting_input'), { turnEndAt: NOW - 20 * MIN, activityAt: NOW }, claude)).toBe(NOW + 5 * MIN);
    expect(promptCacheWarmUntil(row('b', 'awaiting_input'), { activityAt: NOW - MIN }, claude)).toBe(NOW + 4 * MIN);
  });

  it('has no estimate without a lifetime, a stamp, or a row that waits on a person', () => {
    expect(promptCacheTtlMs('codex', {})).toBeUndefined();
    expect(promptCacheTtlMs('claude', { claude: 0 })).toBeUndefined();
    expect(promptCacheTtlMs('claude', { claude: 60 })).toBe(60 * MIN);
    expect(promptCacheWarmUntil(row('a', 'awaiting_input'), { turnEndAt: NOW }, undefined)).toBeUndefined();
    expect(promptCacheWarmUntil(row('b', 'awaiting_input'), {}, claude)).toBeUndefined();
    expect(promptCacheWarmUntil(row('c', 'error'), { turnEndAt: NOW }, claude)).toBeUndefined();
    expect(promptCacheWarmUntil(row('d', 'awaiting_input', { remote: { hostId: 'h', hostLabel: 'h' } }), { turnEndAt: NOW }, claude)).toBeUndefined();
  });
});
