// A Codex pane waiting on its provider (shared/providerWait) keeps its turn
// open, so it would read as running. It reads Waiting (provider) instead:
// idle-class with the waiting clock, never needs you.
import { describe, it, expect } from 'vitest';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { countNeedsAttention, fleetRow, selectFleetPanes } from '../fleet';
import { selectWorkspaceAgentRoster } from '../workspaceAgentRoster';
import { rowStatusMark } from '../../../components/Sidebar/AgentMarks';
import { statusFacet } from '../../../components/Sidebar/workspaceFilter';
import { createProviderWaitSlice, workspaceHasProviderWaiting, type ProviderWaitSlice } from '../../slices/providerWaitSlice';
import type { PaneProviderWait } from '../../../../shared/providerWait';
import type { StoreState } from '../../index';
import type { AgentStatus, Pane, Surface, Workspace } from '../../../../shared/types';

const PTY = 'pty-codex';
const surface: Surface = { id: 's1', ptyId: PTY, title: 'codex', shell: 'zsh', cwd: '/repo', surfaceType: 'terminal' };
const leaf: Pane = { id: 'p1', type: 'leaf', surfaces: [surface], activeSurfaceId: 's1' };
const ws: Workspace = { id: 'w1', name: 'w1', rootPane: leaf, activePaneId: 'p1' };
const wait = (retry: number): PaneProviderWait => ({ provider: 'codex', retry, maxRetries: 5, reason: 'capacity', since: 1, updatedAt: 2 });

describe('provider-wait slice', () => {
  it('keeps the waiting map stable across try updates and drops it on clear', () => {
    const store = create<ProviderWaitSlice>()(immer((...args) => ({
      // @ts-expect-error — minimal test store doesn't match full StoreState
      ...createProviderWaitSlice(...args),
    })));
    store.getState().setProviderWait(PTY, wait(1));
    const waiting = store.getState().providerWaiting;
    expect(waiting).toEqual({ [PTY]: true });
    store.getState().setProviderWait(PTY, wait(2));
    expect(store.getState().providerWaiting).toBe(waiting);
    expect(store.getState().providerWaits[PTY].retry).toBe(2);
    store.getState().setProviderWait(PTY, null);
    expect(store.getState().providerWaiting).toEqual({});
    store.getState().hydrateProviderWaits([{ ptyId: 'other', wait: wait(3) }]);
    expect(Object.keys(store.getState().providerWaits)).toEqual(['other']);
    expect(workspaceHasProviderWaiting({ workspaces: [ws], providerWaiting: { [PTY]: true } }, 'w1')).toBe(true);
  });
});

describe('provider-wait presentation', () => {
  const fleetBase = {
    workspaces: [ws],
    surfaceAgentStatus: {},
    surfaceActivity: {},
    surfaceAgent: { [PTY]: { name: 'Codex CLI', status: 'running' as AgentStatus } },
    hookRunningByPtyId: { [PTY]: true },
  };

  it('Fleet: a running Codex pane waiting on its provider is idle-class with the provider flag', () => {
    const [pane] = selectFleetPanes({ ...fleetBase, providerWaiting: { [PTY]: true } });
    expect(pane).toMatchObject({ agentStatus: 'idle', providerWaiting: true });
    expect(fleetRow(pane).section).toBe('idle');
    expect(countNeedsAttention([pane])).toBe(0);
    const [working] = selectFleetPanes({ ...fleetBase, providerWaiting: {} });
    expect(working.agentStatus).toBe('running');
  });

  it('Sidebar: the roster row and the workspace facet read waiting, not running', () => {
    const state = {
      workspaces: [ws],
      activeWorkspaceId: 'w1',
      surfaceAgent: { [PTY]: { name: 'Codex CLI', status: 'running' } },
      surfaceAgentStatus: {},
      surfacePendingQuestion: {},
      surfaceQuestionSeen: {},
      surfaceActivity: {},
      surfaceActivityAt: { [PTY]: 1_000 },
      surfaceTurnOpenAt: { [PTY]: 1_000 },
      paneLabel: {},
      agentClockMs: 1_000,
      remoteWorkspaces: [],
      usageLimitWaiting: {},
      providerWaiting: { [PTY]: true },
    } as unknown as StoreState;
    const [row] = selectWorkspaceAgentRoster(state, 'w1').rows;
    expect(row).toMatchObject({ status: 'idle', providerWaiting: true, needsAttention: false });
    expect(rowStatusMark(row.status, false, true)).toBe('waiting');
    expect(statusFacet('idle', false, false, true)).toBe('providerWaiting');
    expect(statusFacet('idle', false, true, true)).toBe('usageWaiting');
  });
});
