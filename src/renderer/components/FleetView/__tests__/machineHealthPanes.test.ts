// Fleet's "Panes holding the most" lists the top three trees whose pane is
// open here, by tag and agent; the Paused chip reads the slice's size.
import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { paneTreeRows, paneTreeWhereIn } from '../MachineHealthLine';
import { createPaneTreePauseSlice, pausedChipSize, type PaneTreePauseSlice } from '../../../stores/slices/paneTreePauseSlice';
import { NORMAL_MACHINE_HEALTH, type MachineHealthSnapshot } from '../../../../shared/machineHealth';
import type { PaneTreeUsage } from '../../../../shared/paneTreeUsage';
import type { StoreState } from '../../../stores';

const GB = 1024 ** 3;
const usage = (sessionId: string, bytes: number): PaneTreeUsage => ({ sessionId, bytes, count: 9, detached: 0, unread: 0 });
const leaf = (id: string, ordinal: number, ptyId: string, label?: string) => ({
  id, type: 'leaf' as const, ordinal, surfaces: [{ id: `${id}-s`, ptyId }], activeSurfaceId: `${id}-s`, ...(label ? { metadata: { label } } : {}),
});
const workspaces = [{
  id: 'w', wsOrdinal: 243,
  rootPane: { id: 'root', type: 'branch' as const, direction: 'horizontal' as const, children: [leaf('p1', 3, 's1'), leaf('p2', 4, 's2', 'backend'), leaf('p3', 1, 's3'), leaf('p4', 2, 's4')] },
}] as never;

describe('Panes holding the most', () => {
  it('names each open pane by its label or coordinate and agent, top three, skipping panes not open here', () => {
    const snapshot: MachineHealthSnapshot = {
      ...NORMAL_MACHINE_HEALTH, state: 'critical',
      panes: { metric: 'footprint', sampledAt: 1, panes: [usage('s1', 14 * GB), usage('gone', 5 * GB), usage('s2', 2 * GB), usage('s3', GB), usage('s4', GB / 2)] },
    };
    const where = paneTreeWhereIn(workspaces, {}, { s1: { slug: 'claude' } });
    const rows = paneTreeRows(snapshot, where, { s3: { at: 1 } });
    expect(rows.map((r) => [r.tag, r.agent, r.paused])).toEqual([
      ['#w243-3', 'claude', false],
      ['#backend', undefined, false],
      ['#w243-1', undefined, true],
    ]);
  });

  it('has no rows without pane data', () => {
    expect(paneTreeRows({ ...NORMAL_MACHINE_HEALTH, state: 'critical' }, () => ({ tag: '#x' }), {})).toEqual([]);
  });
});

describe('paused pane slice', () => {
  const store = () => create<PaneTreePauseSlice>()(immer((...a) => createPaneTreePauseSlice(...(a as unknown as Parameters<typeof createPaneTreePauseSlice>)))) as unknown as { getState: () => StoreState };

  it('sets, clears and hydrates; the chip shows a size only when one was seen', () => {
    const s = store();
    s.getState().setPaneTreePaused('s1', { at: 1, bytes: 14 * GB, count: 212 });
    expect(pausedChipSize(s.getState().paneTreePaused['s1'])).toBe('14 GB');
    s.getState().setPaneTreePaused('s1', null);
    expect(s.getState().paneTreePaused).toEqual({});
    s.getState().hydratePaneTreePaused([{ ptyId: 's2', paused: { at: 2, by: 'auto' } }]);
    expect(Object.keys(s.getState().paneTreePaused)).toEqual(['s2']);
    expect(pausedChipSize(s.getState().paneTreePaused['s2'])).toBeNull();
  });

  it('keeps a pane changed while the list was out', () => {
    const s = store();
    s.getState().setPaneTreePaused('s1', null);
    s.getState().setPaneTreePaused('s3', { at: 3 });
    s.getState().hydratePaneTreePaused([{ ptyId: 's1', paused: { at: 1 } }, { ptyId: 's2', paused: { at: 2 } }], new Set(['s1', 's3']));
    expect(Object.keys(s.getState().paneTreePaused).sort()).toEqual(['s2', 's3']);
  });
});
