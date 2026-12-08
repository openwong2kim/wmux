import { describe, it, expect, beforeEach } from 'vitest';
import { useStore } from '../../index';
import { leasesByPty, paneLeasesOf } from '../leasesSlice';
import type { LeaseRow } from '../../../../shared/leases';

const row = (name: string, holder: string | null, extra: Partial<LeaseRow> = {}): LeaseRow => ({
  name,
  holder: holder ? { ptyId: holder, workspaceId: `ws-${holder}` } : null,
  grantedAt: 1,
  ttlSec: 600,
  rev: `b:${name}`,
  waiters: [],
  ...extra,
});

describe('leasesByPty', () => {
  it('maps holders, waiters and the reserved pane, names sorted', () => {
    const map = leasesByPty({
      sim: row('sim', 'pa', { waiters: [{ ptyId: 'pb', workspaceId: 'ws-b', since: 1, expiresAt: 2 }] }),
      gpu: row('gpu', 'pa'),
      db: row('db', null, { reservedFor: { ptyId: 'pc', workspaceId: 'ws-c', until: 9 } }),
    });
    expect(map.pa).toEqual({ holds: ['gpu', 'sim'], waitingFor: [] });
    expect(map.pb).toEqual({ holds: [], waitingFor: ['sim'] });
    expect(map.pc).toEqual({ holds: [], waitingFor: ['db'] });
  });

  it('paneLeasesOf merges a pane\'s tabs and returns a stable empty value', () => {
    const map = leasesByPty({ sim: row('sim', 'pa'), gpu: row('gpu', 'pb') });
    expect(paneLeasesOf(map, ['pa', 'pb'])).toEqual({ holds: ['gpu', 'sim'], waitingFor: [] });
    expect(paneLeasesOf(map, ['pa'])).toBe(map.pa);
    expect(paneLeasesOf(map, ['zz', undefined])).toBe(paneLeasesOf(map, []));
  });
});

describe('leases slice', () => {
  beforeEach(() => useStore.setState(useStore.getInitialState()));

  it('hydrates, follows changes, and forgets a freed name', () => {
    useStore.getState().hydrateLeases([row('sim', 'pa')]);
    expect(useStore.getState().leasesByPty.pa?.holds).toEqual(['sim']);
    useStore.getState().setLease('gpu', row('gpu', 'pb'));
    expect(Object.keys(useStore.getState().leases).sort()).toEqual(['gpu', 'sim']);
    useStore.getState().setLease('sim', null);
    expect(useStore.getState().leasesByPty.pa).toBeUndefined();
    // A restarted daemon hydrates an empty table.
    useStore.getState().hydrateLeases([]);
    expect(useStore.getState().leases).toEqual({});
  });

  it('a hydrate keeps names changed after the list was asked for', () => {
    useStore.getState().hydrateLeases([row('sim', 'pa'), row('db', 'pc')]);
    // Events after the list began: gpu claimed, db freed.
    useStore.getState().setLease('gpu', row('gpu', 'pb'));
    useStore.getState().setLease('db', null);
    useStore.getState().hydrateLeases([row('sim', 'pz'), row('db', 'pc')], new Set(['gpu', 'db']));
    expect(Object.keys(useStore.getState().leases).sort()).toEqual(['gpu', 'sim']);
    expect(useStore.getState().leases.sim.holder?.ptyId).toBe('pz');
  });
});
